"""Headless JSON runner wrapping Thysrael/Horizon (MIT, v2.1.0).

Runs collect -> analyze (0-10 AI scoring) -> select (threshold + cross-source topic dedup)
and writes structured JSON for pipeline/src/horizon-news.ts to validate and publish to KV.
Never prints secrets or raw API error payloads.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from rich.console import Console

from src.models import AIProvider
from src.orchestrator import HorizonOrchestrator
from src.storage.manager import StorageManager


def resolve_provider() -> tuple[AIProvider, str, str, str | None] | None:
    """Pick the first configured LLM key from env vars: (provider, model, api_key_env, base_url)."""
    if os.environ.get("GOOGLE_API_KEY"):
        return (
            AIProvider.GEMINI,
            os.environ.get("HORIZON_MODEL") or "gemini-3.6-flash",
            "GOOGLE_API_KEY",
            None,
        )
    if os.environ.get("GEMINI_API_KEY"):
        return (
            AIProvider.GEMINI,
            os.environ.get("HORIZON_MODEL") or "gemini-3.6-flash",
            "GEMINI_API_KEY",
            None,
        )
    if os.environ.get("OPENAI_API_KEY"):
        return (
            AIProvider.OPENAI,
            os.environ.get("HORIZON_MODEL") or "gpt-4.1-mini",
            "OPENAI_API_KEY",
            os.environ.get("HORIZON_BASE_URL") or None,
        )
    if os.environ.get("ANTHROPIC_API_KEY"):
        return (
            AIProvider.ANTHROPIC,
            os.environ.get("HORIZON_MODEL") or "claude-haiku-4-5",
            "ANTHROPIC_API_KEY",
            None,
        )
    if os.environ.get("OPENROUTER_API_KEY"):
        return (
            AIProvider.OPENAI,
            os.environ.get("HORIZON_MODEL") or "deepseek/deepseek-v4.1-flash-1214",
            "OPENROUTER_API_KEY",
            "https://openrouter.ai/api/v1",
        )
    return None


async def run_export(config_path: Path, data_dir: Path, out_path: Path, hours: int, horizon_dir: Path) -> int:
    chosen = resolve_provider()
    if chosen is None:
        print("horizon-export: no LLM API key found in env; skipping")
        return 2

    provider, model, key_env, base_url = chosen
    storage = StorageManager(data_dir=str(data_dir), config_path=str(config_path))
    config = storage.load_config()
    config.ai.provider = provider
    config.ai.model = model
    config.ai.api_key_env = key_env
    if base_url:
        config.ai.base_url = base_url

    console = Console(stderr=True)
    orch = HorizonOrchestrator(config, storage, console=console, base_dir=horizon_dir)
    since = datetime.now(timezone.utc) - timedelta(hours=max(1, min(hours, 168)))

    report, merged = await orch.collect_for_digest(since)
    if report.status == "failure" and not merged:
        raise RuntimeError("Horizon collection failed for all sources")

    analyzed = await orch.analyze_items(merged)
    selected = await orch.select_digest_items(analyzed)

    payload = {
        "engine": "horizon",
        "version": "2.1.0",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "provider": provider.value,
        "model": model,
        "fetched": report.total_fetched,
        "analyzed": len(analyzed),
        "selected": len(selected.items),
        "items": [
            {
                "title": item.title,
                "url": str(item.url),
                "published_at": item.published_at.isoformat(),
                "source_type": item.source_type.value,
                "author": item.author,
                "metadata": {
                    k: v
                    for k, v in (item.metadata or {}).items()
                    if k in ("source_name", "feed_name", "category", "score", "hn_url") and isinstance(v, (str, int, float))
                },
                "score": item.processing.analysis.score if (item.processing and item.processing.analysis) else None,
                "summary": item.processing.analysis.summary if (item.processing and item.processing.analysis) else None,
                "tags": list(item.processing.analysis.tags) if (item.processing and item.processing.analysis) else [],
            }
            for item in selected.items
        ],
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"horizon-export: ok fetched={report.total_fetched} analyzed={len(analyzed)} selected={len(selected.items)}")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--horizon-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--hours", type=int, default=36)
    args = parser.parse_args()
    code = asyncio.run(
        run_export(
            config_path=Path(args.config),
            data_dir=Path(args.data_dir),
            out_path=Path(args.out),
            hours=args.hours,
            horizon_dir=Path(args.horizon_dir),
        )
    )
    raise SystemExit(code)


if __name__ == "__main__":
    main()
