"""Request-local ID retrieval for the pinned Hindsight 1.3.2 Reflect agent.

No temporary banks, tag edits, document expansion, or cross-request state.
Designed for LUCA's private single-tenant deployment only.
"""
import asyncio
import hashlib
import json
import re
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from hindsight_api.config import get_config
from hindsight_api.engine.reflect.agent import run_reflect_agent
from hindsight_api.engine.reflect.tokenization import count_prompt_tokens
from hindsight_api.extensions.builtin.tenant import DefaultTenantExtension
from hindsight_api.extensions.http import HttpExtension
from hindsight_api.models import RequestContext


class Pointer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    stamp: str = Field(pattern="^[a-f0-9]{64}$")


class Review(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nonce: UUID
    query: str = Field(max_length=32000)
    max_tokens: int = Field(ge=256, le=4096)
    response_schema: dict
    facts: list[Pointer] = Field(max_length=72)
    signals: list[Pointer] = Field(max_length=96)


def require(ok):
    if not ok:
        raise HTTPException(409, "Stale or invalid review scope")


async def retrieve(memory, bank, context, body):
    """Resolve the ordered allowlist, never a semantic search over the account."""
    rooms, tasks, records = {}, {}, []
    for kind, pointers in (("fact", body.facts), ("signal", body.signals)):
        if not pointers:
            continue
        ids = [str(p.id) for p in pointers]
        lookup = await memory.get_memory_units(bank if kind == "fact" else bank + "-review", ids, context)
        require(not lookup.missing and set(ids) == set(lookup.items))
        messages = [lookup.items[i]["metadata"]["message_id"] for i in ids]
        for n, pointer in enumerate(pointers, 1):
            uid = str(pointer.id)
            row = lookup.items[uid]
            require(str(row["id"]) == uid and row["state"] == "valid" and row["type"] == "world" and row["tags"] == [])
            meta = row["metadata"]
            room, message = meta["session_id"], meta["message_id"]
            at = row["mentioned_at"]
            if isinstance(at, datetime):
                at = at.isoformat()
            parts = [uid, row["document_id"], room, message, at, row["text"]]
            raw = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()
            require(hashlib.sha256(raw).hexdigest() == pointer.stamp)
            entry = dict(kind=kind, number=n, room=rooms.setdefault(room, len(rooms)+1))
            if kind == "fact":
                entry["text"] = row["text"]
            else:
                item = json.loads(row["text"])
                entry.update(type=item["type"], outcome=item["outcome"])
                for field in ("scope", "mode", "domain", "kind", "origin"):
                    if field in item:
                        entry["strength" if field == "kind" else field] = item[field]
                if item["type"] == "reminder":
                    entry["object"] = tasks.setdefault(item["id"], len(tasks)+1)
                if item.get("task"):
                    entry["task"] = tasks.setdefault(item["task"], len(tasks)+1)
                if item["type"] == "feedback":
                    require(item["previous"] in messages)
                    entry["action"] = messages.index(item["previous"]) + 1
            records.append(dict(id=uid, fact_type="world", mentioned_at=at,
                                text=json.dumps(entry, ensure_ascii=False, separators=(",", ":"))))
    return records


class LucaReview(HttpExtension):
    def get_router(self, memory):
        router = APIRouter()

        @router.post("/luca/{bank}/reflect")
        async def review(bank: str, body: Review, request: Request):
            config = get_config()
            # Never bypass a deployment's custom Reflect policy or store review prompts.
            require(type(memory.tenant_extension) is DefaultTenantExtension)
            require(not memory._operation_validator and not config.llm_trace_enabled)
            require(re.fullmatch(r"luca-[a-f0-9]{48}", bank))
            token = request.headers.get("authorization", "")
            context = RequestContext(api_key=token.removeprefix("Bearer ") or None)
            ids = [str(p.id) for p in body.facts + body.signals]
            require(ids and len(ids) == len(set(ids)))
            seen = []

            async def recall(query, max_tokens, max_chunk_tokens):
                require(not await request.is_disconnected())
                rows = await retrieve(memory, bank, context, body)
                # Completeness matters for counterevidence. Never silently truncate.
                require(count_prompt_tokens(json.dumps(rows, ensure_ascii=False)) <= 16000)
                seen[:] = [r["id"] for r in rows]
                return dict(query=query, memories=rows, chunks={})

            async def disabled(*args):
                raise HTTPException(403, "Tool unavailable")

            async with asyncio.timeout(23):
                # Authenticate and check the scope before any model call, then re-read on recall.
                await retrieve(memory, bank, context, body)
                require(not await request.is_disconnected())
                resolved = await memory._config_resolver.resolve_full_config(bank, context)
                llm = memory._llm_for_reflect_operation("reflect").with_config(
                    resolved, bank_id=bank, operation="reflect")
                result = await run_reflect_agent(
                    llm_config=llm, bank_id=bank, bank_profile={"name": "Review"},
                    query=body.query, budget="low", max_tokens=body.max_tokens,
                    response_schema=body.response_schema, llm_output_language=resolved.llm_output_language,
                    max_iterations=max(1, config.reflect_max_iterations // 2),
                    max_context_tokens=config.reflect_max_context_tokens,
                    recall_fn=recall, store_document_text=False, include_observations=False,
                    expand_fn=disabled, search_observations_fn=disabled,
                    search_mental_models_fn=disabled, read_mental_models_fn=disabled)
                require(seen == ids and not await request.is_disconnected())
                return dict(nonce=body.nonce, retrieved=seen, selected=result.used_memory_ids,
                            text=result.text, structured_output=result.structured_output,
                            structured_output_error=result.structured_output_error)

        return router
