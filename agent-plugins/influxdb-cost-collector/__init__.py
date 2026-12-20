"""InfluxDB Cost Collector — real-time reconciled LLM cost & tool telemetry for Hermes Agent.

Hooks ``post_api_request``, ``post_auxiliary_call``, and ``post_tool_call`` to
compute per-call USD costs using a 3-tier reconciled pricing pipeline and ship
InfluxDB v2 line protocol points in a non-blocking background thread:

  1. Provider-reported actual cost (``usage.cost_usd`` / ``provider_cost``) if present.
  2. Hermes's canonical ``agent.usage_pricing.estimate_usage_cost`` (exact same
     rate card as ``state.db`` — Nous ``/v1/models``, official vendor snapshots,
     Anthropic 5m/1h cache-write TTLs, Gemini context tiers, subscription-included
     ``$0.00``).
  3. Cached OpenRouter ``/api/v1/models`` catalog with provider routing-tag
     normalization (``:tag``, ``~``, ``-latest``) as fallback.

Schema is 100% compatible with Grafana dashboards built for ``log_shipper.py``:
  - ``llm_api_call,agent=...,session=...,model=...,provider=...``
      ``input_tokens=Ni,output_tokens=Ni,cache_read_tokens=Ni,cache_write_tokens=Ni,
       cache_pct=Ni,latency_s=F,cost_usd=F,cost_source="...",task="..."``
  - ``tool_call,agent=...,session=...,tool=...``
      ``duration_s=F,output_chars=Ni``

Also optionally updates ``~/.hermes/session_costs.db`` incrementally so local
readers stay current without a polling cron.
"""

from __future__ import annotations

import atexit
import json
import logging
import os
import queue
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_PRICING_TTL_S = 86_400
_FLUSH_INTERVAL_S = 2.0
_BATCH_SIZE = 50
_QUEUE_MAX = 2000


def _esc_tag(value: Any) -> str:
    s = str(value or "unknown").strip() or "unknown"
    return (
        s.replace("\\", "\\\\")
        .replace(",", "\\,")
        .replace("=", "\\=")
        .replace(" ", "\\ ")
        .replace("\n", "")
        .replace("\r", "")
    )


def _esc_str_field(value: Any) -> str:
    s = str(value or "").replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    return f'"{s}"'


def _hermes_home() -> Path:
    env = os.environ.get("HERMES_HOME", "").strip()
    if env:
        return Path(env).expanduser()
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            return Path(local_app) / "hermes"
    return Path.home() / ".hermes"


def _load_dotenv_value(home: Path, key: str) -> str:
    env_path = home / ".env"
    if not env_path.is_file():
        return ""
    try:
        for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == key:
                return v.strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def _extract_tokens(usage: dict[str, Any]) -> tuple[int, int, int, int, int]:
    """Return ``(total_prompt, non_cached_input, output, cache_read, cache_write)``.

    Hermes's normalized hook summary (from ``CanonicalUsage``) includes BOTH
    ``input_tokens`` (non-cached) and ``prompt_tokens`` (total = input +
    cache_read + cache_write). When both are present we trust them directly,
    avoiding double-subtraction or undercounting across providers.
    """
    cache_read = max(0, int(usage.get("cache_read_tokens") or 0))
    cache_write = max(0, int(usage.get("cache_write_tokens") or 0))
    output_tok = max(0, int(usage.get("output_tokens") or usage.get("completion_tokens") or 0))

    has_prompt = "prompt_tokens" in usage and usage["prompt_tokens"] is not None
    has_input = "input_tokens" in usage and usage["input_tokens"] is not None

    if has_prompt and has_input:
        total_prompt = max(0, int(usage["prompt_tokens"]))
        non_cached = max(0, int(usage["input_tokens"]))
        # Sanity check: some raw OpenAI dicts set input_tokens == prompt_tokens
        if non_cached == total_prompt and (cache_read > 0 or cache_write > 0):
            non_cached = max(0, total_prompt - cache_read - cache_write)
    elif has_prompt:
        total_prompt = max(0, int(usage["prompt_tokens"]))
        non_cached = max(0, total_prompt - cache_read - cache_write)
    elif has_input:
        # CanonicalUsage-only shape: input_tokens is non-cached
        non_cached = max(0, int(usage["input_tokens"]))
        total_prompt = non_cached + cache_read + cache_write
    else:
        total_prompt = 0
        non_cached = 0

    return total_prompt, non_cached, output_tok, cache_read, cache_write


def _price_via_hermes(
    *,
    model: str,
    provider: str,
    base_url: str,
    non_cached_input: int,
    output_tokens: int,
    cache_read: int,
    cache_write: int,
    reasoning_tokens: int = 0,
    cache_write_by_ttl: Any = (),
) -> tuple[float, str] | None:
    """Use Hermes's canonical ``agent.usage_pricing.estimate_usage_cost``."""
    try:
        from agent.usage_pricing import CanonicalUsage, estimate_usage_cost
    except Exception:
        return None
    try:
        ttl_tuple: tuple[tuple[str, int], ...] = ()
        if isinstance(cache_write_by_ttl, (list, tuple)):
            ttl_tuple = tuple(
                (str(item[0]), int(item[1]))
                for item in cache_write_by_ttl
                if isinstance(item, (list, tuple)) and len(item) == 2
            )
        cu = CanonicalUsage(
            input_tokens=non_cached_input,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
            reasoning_tokens=reasoning_tokens,
            request_count=1,
            cache_write_by_ttl=ttl_tuple,
        )
        res = estimate_usage_cost(
            model,
            cu,
            provider=provider or None,
            base_url=base_url or None,
        )
        if res.status in {"actual", "estimated", "included"} and res.amount_usd is not None:
            return float(res.amount_usd), f"hermes:{res.source}"
    except Exception as exc:
        logger.debug("influxdb-cost-collector: hermes usage_pricing failed for %s: %s", model, exc)
    return None


class _PricingCatalog:
    """3-tier reconciled pricing: provider actual -> Hermes canonical -> OpenRouter catalog."""

    def __init__(self, cache_path: Path, openrouter_key: str) -> None:
        self._cache_path = cache_path
        self._api_key = openrouter_key
        self._lock = threading.Lock()
        self._pricing: dict[str, dict[str, float]] = {}
        self._fetched_at: float = 0.0
        self._refreshing = False
        self._unpriced_warned: set[str] = set()
        self._load_from_disk()

    def _load_from_disk(self) -> None:
        if not self._cache_path.is_file():
            return
        try:
            data = json.loads(self._cache_path.read_text(encoding="utf-8"))
            self._pricing = data.get("pricing") or {}
            self._fetched_at = float(data.get("fetched_at") or 0.0)
        except Exception as exc:
            logger.debug("influxdb-cost-collector: failed reading pricing cache: %s", exc)

    def maybe_refresh_async(self) -> None:
        if not self._api_key:
            return
        with self._lock:
            if self._refreshing:
                return
            if self._pricing and (time.time() - self._fetched_at) < _PRICING_TTL_S:
                return
            self._refreshing = True
        threading.Thread(target=self._refresh_worker, name="influx-pricing-refresh", daemon=True).start()

    def _refresh_worker(self) -> None:
        try:
            req = urllib.request.Request(
                "https://openrouter.ai/api/v1/models",
                headers={"Authorization": f"Bearer {self._api_key}"},
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            pricing: dict[str, dict[str, float]] = {}
            for m in data.get("data", []):
                slug = m.get("id", "")
                if not slug:
                    continue
                p = m.get("pricing") or {}
                pricing[slug] = {
                    "prompt": float(p.get("prompt") or 0),
                    "completion": float(p.get("completion") or 0),
                    "cache_read": float(p.get("input_cache_read") or 0),
                    "cache_write": float(p.get("input_cache_write") or 0),
                }
            if pricing:
                now = time.time()
                with self._lock:
                    self._pricing = pricing
                    self._fetched_at = now
                self._cache_path.parent.mkdir(parents=True, exist_ok=True)
                self._cache_path.write_text(
                    json.dumps({"fetched_at": now, "model_count": len(pricing), "pricing": pricing}, indent=2),
                    encoding="utf-8",
                )
                logger.info("influxdb-cost-collector: refreshed OpenRouter fallback pricing for %d models", len(pricing))
        except Exception as exc:
            logger.debug("influxdb-cost-collector: pricing refresh failed: %s", exc)
        finally:
            with self._lock:
                self._refreshing = False

    def resolve_openrouter(self, model: str) -> dict[str, float]:
        if not model:
            return {}
        bare = model.split(":", 1)[0]
        candidates = [model, bare]
        if bare.startswith("~"):
            candidates.append(bare.lstrip("~"))
        if bare.endswith("-latest"):
            candidates.append(bare[: -len("-latest")])
        with self._lock:
            for cand in candidates:
                p = self._pricing.get(cand)
                if p:
                    return p
        return {}

    def compute_cost(
        self,
        *,
        model: str,
        provider: str,
        base_url: str,
        non_cached_input: int,
        output_tokens: int,
        cache_read: int,
        cache_write: int = 0,
        reasoning_tokens: int = 0,
        cache_write_by_ttl: Any = (),
        provider_cost: float | None = None,
    ) -> tuple[float, str]:
        # Tier 1: Provider-reported actual cost
        if provider_cost is not None and provider_cost > 0:
            return float(provider_cost), "provider_reported"

        # Tier 2: Hermes's canonical pricing engine (matches state.db)
        hermes_res = _price_via_hermes(
            model=model,
            provider=provider,
            base_url=base_url,
            non_cached_input=non_cached_input,
            output_tokens=output_tokens,
            cache_read=cache_read,
            cache_write=cache_write,
            reasoning_tokens=reasoning_tokens,
            cache_write_by_ttl=cache_write_by_ttl,
        )
        if hermes_res is not None:
            return hermes_res

        # Tier 3: OpenRouter catalog fallback with routing-tag normalization
        self.maybe_refresh_async()
        p = self.resolve_openrouter(model)
        if not p:
            if model and model not in self._unpriced_warned:
                self._unpriced_warned.add(model)
                logger.warning(
                    "influxdb-cost-collector: model %r (provider=%s) missing from pricing catalogs (cost=$0.00)",
                    model,
                    provider,
                )
            return 0.0, "unknown"

        cost = (
            non_cached_input * p.get("prompt", 0.0)
            + cache_read * p.get("cache_read", 0.0)
            + cache_write * p.get("cache_write", p.get("prompt", 0.0))
            + output_tokens * p.get("completion", 0.0)
        )
        return cost, "openrouter_catalog"


class _InfluxCollector:
    """Queues line-protocol points and flushes to InfluxDB v2 off the turn thread."""

    def __init__(
        self,
        *,
        url: str,
        token: str,
        org: str,
        bucket: str,
        agent_name: str,
        pricing: _PricingCatalog,
        sidecar_db: Path | None,
    ) -> None:
        self.url = url.rstrip("/")
        self.token = token
        self.org = org
        self.bucket = bucket
        self.agent_name = agent_name
        self.pricing = pricing
        self.sidecar_db = sidecar_db

        self._queue: queue.Queue[tuple[str, str | None, float]] = queue.Queue(maxsize=_QUEUE_MAX)
        self._last_tool: dict[str, tuple[str, float]] = {}
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._worker, name="influx-cost-writer", daemon=True)
        self._thread.start()
        atexit.register(self.shutdown)

    def _enqueue(self, line: str, session_id: str | None = None, cost_delta: float = 0.0) -> None:
        try:
            self._queue.put_nowait((line, session_id, cost_delta))
        except queue.Full:
            logger.debug("influxdb-cost-collector: queue full, dropping point")

    def on_tool_call(self, **kwargs: Any) -> None:
        try:
            session = str(kwargs.get("session_id") or "").strip()
            tool = str(kwargs.get("tool_name") or "").strip()
            if not tool:
                return
            duration_ms = float(kwargs.get("duration_ms") or 0.0)
            duration_s = max(0.0, duration_ms / 1000.0)
            result = kwargs.get("result")
            output_chars = len(result) if isinstance(result, str) else len(str(result or ""))
            epoch = int(time.time())
            if session:
                self._last_tool[session] = (tool, time.time())
            tags = f"agent={_esc_tag(self.agent_name)},session={_esc_tag(session)},tool={_esc_tag(tool)}"
            fields = f"duration_s={duration_s:.4f},output_chars={int(output_chars)}i"
            self._enqueue(f"tool_call,{tags} {fields} {epoch}")
        except Exception as exc:
            logger.debug("influxdb-cost-collector: on_tool_call error: %s", exc)

    def on_api_request(self, *, aux: bool = False, **kwargs: Any) -> None:
        try:
            if aux and kwargs.get("error"):
                return
            usage = kwargs.get("usage")
            if not isinstance(usage, dict):
                resp = kwargs.get("response")
                usage = resp.get("usage") if isinstance(resp, dict) else None
            if not isinstance(usage, dict):
                return

            session = str(kwargs.get("session_id") or "").strip()
            model = str(kwargs.get("model") or kwargs.get("response_model") or "unknown").strip()
            provider = str(kwargs.get("provider") or "unknown").strip()
            base_url = str(kwargs.get("base_url") or "").strip()
            latency = float(kwargs.get("api_duration") or kwargs.get("duration") or 0.0)
            epoch = int(kwargs.get("ended_at") or time.time())

            total_prompt, non_cached, output_tok, cache_read, cache_write = _extract_tokens(usage)
            reasoning_tok = max(0, int(usage.get("reasoning_tokens") or 0))
            if total_prompt == 0 and output_tok == 0:
                return

            denom = total_prompt if total_prompt > 0 else 1
            cache_pct = int(round((cache_read / denom) * 100)) if cache_read > 0 else 0

            provider_cost_raw = usage.get("cost_usd") or usage.get("provider_cost")
            provider_cost = float(provider_cost_raw) if provider_cost_raw is not None else None

            cost, cost_source = self.pricing.compute_cost(
                model=model,
                provider=provider,
                base_url=base_url,
                non_cached_input=non_cached,
                output_tokens=output_tok,
                cache_read=cache_read,
                cache_write=cache_write,
                reasoning_tokens=reasoning_tok,
                cache_write_by_ttl=usage.get("cache_write_by_ttl") or (),
                provider_cost=provider_cost,
            )

            task = str(kwargs.get("aux_task") or "aux").strip() if aux else "main"

            tags = (
                f"agent={_esc_tag(self.agent_name)},"
                f"session={_esc_tag(session)},"
                f"model={_esc_tag(model)},"
                f"provider={_esc_tag(provider)}"
            )
            fields = (
                f"input_tokens={total_prompt}i,"
                f"output_tokens={output_tok}i,"
                f"cache_read_tokens={cache_read}i,"
                f"cache_write_tokens={cache_write}i,"
                f"cache_pct={cache_pct}i,"
                f"latency_s={latency:.4f},"
                f"cost_usd={cost:.10f},"
                f"cost_source={_esc_str_field(cost_source)},"
                f"task={_esc_str_field(task)}"
            )

            if aux:
                aux_task = kwargs.get("aux_task")
                if aux_task:
                    fields += f",aux_task={_esc_str_field(aux_task)}"
            elif session:
                last = self._last_tool.get(session)
                if last and (time.time() - last[1]) <= 5.0:
                    fields += f",tool={_esc_str_field(last[0])}"

            self._enqueue(f"llm_api_call,{tags} {fields} {epoch}", session_id=session or None, cost_delta=cost)
        except Exception as exc:
            logger.debug("influxdb-cost-collector: on_api_request error: %s", exc)

    def _post_influx(self, payload: bytes) -> bool:
        params = urllib.parse.urlencode({"org": self.org, "bucket": self.bucket, "precision": "s"})
        req = urllib.request.Request(
            f"{self.url}/api/v2/write?{params}",
            data=payload,
            headers={
                **({"Authorization": f"Token {self.token}"} if self.token else {}),
                "Content-Type": "text/plain; charset=utf-8",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                if resp.status >= 400:
                    logger.warning("influxdb-cost-collector: InfluxDB write HTTP %s", resp.status)
                    return False
                return True
        except Exception as exc:
            logger.debug("influxdb-cost-collector: InfluxDB write failed: %s", exc)
            return False

    def _flush_batch(self, batch: list[tuple[str, str | None, float]]) -> None:
        if not batch:
            return
        payload = ("\n".join(item[0] for item in batch) + "\n").encode("utf-8")
        if not self._post_influx(payload):
            # One brief retry for transient LAN blips
            time.sleep(0.5)
            self._post_influx(payload)

        if self.sidecar_db:
            deltas: dict[str, float] = {}
            for _, sid, cost in batch:
                if sid and cost > 0:
                    deltas[sid] = deltas.get(sid, 0.0) + cost
            if deltas:
                self._update_sidecar(deltas)

    def _update_sidecar(self, deltas: dict[str, float]) -> None:
        assert self.sidecar_db is not None
        try:
            self.sidecar_db.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.sidecar_db), timeout=5.0)
            try:
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS session_costs (
                        session_id TEXT PRIMARY KEY,
                        cost_usd REAL NOT NULL,
                        updated_at REAL NOT NULL
                    )"""
                )
                now = time.time()
                conn.executemany(
                    """INSERT INTO session_costs (session_id, cost_usd, updated_at)
                       VALUES (?, ?, ?)
                       ON CONFLICT(session_id) DO UPDATE SET
                         cost_usd = cost_usd + excluded.cost_usd,
                         updated_at = excluded.updated_at""",
                    [(sid, cost, now) for sid, cost in deltas.items()],
                )
                conn.commit()
            finally:
                conn.close()
        except Exception as exc:
            logger.debug("influxdb-cost-collector: sidecar DB update failed: %s", exc)

    def _worker(self) -> None:
        batch: list[tuple[str, str | None, float]] = []
        last_flush = time.monotonic()
        while not self._stop.is_set():
            try:
                item = self._queue.get(timeout=0.5)
                batch.append(item)
            except queue.Empty:
                pass
            now = time.monotonic()
            if batch and (len(batch) >= _BATCH_SIZE or (now - last_flush) >= _FLUSH_INTERVAL_S):
                self._flush_batch(batch)
                batch = []
                last_flush = now
        while True:
            try:
                batch.append(self._queue.get_nowait())
            except queue.Empty:
                break
        if batch:
            self._flush_batch(batch)

    def shutdown(self) -> None:
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout=3.0)


def register(ctx: Any) -> None:
    """Hermes Agent plugin entry point."""
    home = _hermes_home()

    file_cfg: dict[str, Any] = {}
    cfg_path = home / "plugin-data" / "influxdb-cost-collector" / "config.json"
    if cfg_path.is_file():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                file_cfg = loaded
        except Exception as exc:
            logger.debug("influxdb-cost-collector: failed reading %s: %s", cfg_path, exc)

    def _cfg(env_key: str, file_key: str, default: str = "") -> str:
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
        val = _load_dotenv_value(home, env_key)
        if val:
            return val
        raw = file_cfg.get(file_key)
        if raw is not None and str(raw).strip():
            return str(raw).strip()
        return default

    url = _cfg("INFLUXDB_URL", "url")
    if not url:
        logger.debug("influxdb-cost-collector: INFLUXDB_URL not set; plugin inactive")
        return

    token = _cfg("INFLUXDB_TOKEN", "token")
    org = _cfg("INFLUXDB_ORG", "org", "hermes")
    bucket = _cfg("INFLUXDB_BUCKET", "bucket", "system_metrics")
    agent_name = _cfg("INFLUXDB_AGENT_NAME", "agent_name") or _cfg("AGENT_NAME", "agent_name") or socket.gethostname()
    sidecar_enabled = _cfg("INFLUXDB_SIDECAR_DB", "sidecar_db", "true").lower() not in {"0", "false", "no", "off"}
    openrouter_key = _cfg("OPENROUTER_API_KEY", "openrouter_api_key")

    pricing = _PricingCatalog(home / "model_pricing_cache.json", openrouter_key)
    pricing.maybe_refresh_async()

    collector = _InfluxCollector(
        url=url,
        token=token,
        org=org,
        bucket=bucket,
        agent_name=agent_name,
        pricing=pricing,
        sidecar_db=(home / "session_costs.db") if sidecar_enabled else None,
    )

    ctx.register_hook("post_api_request", lambda **kw: collector.on_api_request(aux=False, **kw))
    ctx.register_hook("post_auxiliary_call", lambda **kw: collector.on_api_request(aux=True, **kw))
    ctx.register_hook("post_tool_call", collector.on_tool_call)
    logger.info(
        "influxdb-cost-collector: active (agent=%s -> %s org=%s bucket=%s)",
        agent_name,
        url,
        org,
        bucket,
    )
