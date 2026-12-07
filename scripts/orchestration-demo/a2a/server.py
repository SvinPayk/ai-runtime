import json
import logging
import os

import httpx
from fastapi import FastAPI

from a2a.server.agent_execution import AgentExecutor, RequestContext
from a2a.server.events import EventQueue
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.routes import add_a2a_routes_to_fastapi, create_agent_card_routes, create_rest_routes
from a2a.server.tasks import InMemoryTaskStore, TaskUpdater
from a2a.types import AgentCapabilities, AgentCard, AgentInterface, AgentSkill, Part, Task, TaskState, TaskStatus
from a2a.utils.errors import UnsupportedOperationError


logger = logging.getLogger("uvicorn.error")
PROFILES = {
    "orchestrator": ("OpenCode Orchestrator", "Распределение запросов между IPAM и маршрутизацией", "network-orchestrator"),
    "ipam": ("OpenCode IPAM", "NetBox, инвентаризация, сайты, IPAM, частные префиксы", "network-design"),
    "routing": ("OpenCode Routing", "RIPEstat, публичные AS, BGP, анонсы префиксов", "internet-routing"),
}
ROLE = os.environ["A2A_ROLE"]
NAME, DESCRIPTION, AGENT = PROFILES[ROLE]


async def checked_request(client, method, url, **kwargs):
    response = await client.request(method, url, **kwargs)
    response.raise_for_status()
    return response.json() if response.content else None


def delegation_metadata(messages):
    calls = []
    for entry in reversed(messages):
        for part in entry.get("content", []):
            if part.get("type") != "tool" or part.get("name") != "a2a_call":
                continue
            for block in part.get("state", {}).get("content", []):
                if block.get("type") != "text":
                    continue
                try:
                    result = json.loads(block["text"])
                except json.JSONDecodeError:
                    continue
                if isinstance(result, dict) and "domain" in result and "state" in result:
                    calls.append({key: result[key] for key in ("domain", "taskId", "state") if key in result})
    return calls


async def ask_opencode(question):
    async with httpx.AsyncClient(
        base_url=os.environ["OPENCODE_URL"],
        auth=("opencode", os.environ["OPENCODE_PASSWORD"]),
        timeout=httpx.Timeout(120, connect=5),
        trust_env=False,
    ) as client:
        session = await checked_request(client, "POST", "/api/session", json={
            "title": "A2A request", "agent": AGENT, "location": {"directory": "/workspace"},
        })
        session_id = session["data"]["id"]
        path = f"/api/session/{session_id}"
        try:
            await checked_request(client, "POST", f"{path}/prompt", json={"text": question})
            await checked_request(client, "POST", f"/api/experimental/session/{session_id}/wait")
            messages = (await checked_request(client, "GET", f"{path}/message"))["data"]
            for entry in messages:
                if entry["type"] == "assistant":
                    text = "\n".join(part["text"] for part in entry.get("content", [])
                                     if part["type"] == "text" and part.get("text")).strip()
                    if text:
                        return text, delegation_metadata(messages)
            raise RuntimeError(f"{NAME} returned no answer")
        finally:
            try:
                await checked_request(client, "DELETE", path, timeout=5)
            except httpx.HTTPError:
                logger.warning("Could not clean up OpenCode session %s", session_id)


class OpenCodeExecutor(AgentExecutor):
    async def execute(self, context: RequestContext, event_queue: EventQueue):
        task_id, context_id = context.task_id, context.context_id
        await event_queue.enqueue_event(Task(
            id=task_id, context_id=context_id, status=TaskStatus(state=TaskState.TASK_STATE_SUBMITTED),
            history=[context.message],
        ))
        updater = TaskUpdater(event_queue, task_id, context_id)
        question = context.get_user_input().strip()
        if not question or len(question) > 16000:
            await updater.reject(updater.new_agent_message([Part(text="Нужен текстовый запрос до 16000 символов.")]))
            return
        await updater.start_work()
        try:
            answer, delegations = await ask_opencode(question)
            if delegations:
                await updater.add_artifact([Part(text=json.dumps(delegations))], name="delegations", last_chunk=True)
            await updater.add_artifact([Part(text=answer)], name="answer", last_chunk=True)
            await updater.complete()
        except Exception:
            logger.exception("OpenCode failed for A2A task %s", task_id)
            await updater.failed(updater.new_agent_message([Part(text=f"{NAME}: выполнение завершилось ошибкой.")]))

    async def cancel(self, context: RequestContext, event_queue: EventQueue):
        raise UnsupportedOperationError("Cancellation is not supported by this adapter")


card = AgentCard(
    name=NAME, description=DESCRIPTION, version="1.0.0",
    capabilities=AgentCapabilities(streaming=True, push_notifications=False),
    default_input_modes=["text/plain"], default_output_modes=["text/plain"],
    skills=[AgentSkill(id=ROLE, name=NAME, description=DESCRIPTION, tags=[ROLE])],
    supported_interfaces=[AgentInterface(
        url=os.environ["A2A_PUBLIC_URL"], protocol_binding="HTTP+JSON", protocol_version="1.0",
    )],
)
handler = DefaultRequestHandler(agent_executor=OpenCodeExecutor(), task_store=InMemoryTaskStore(), agent_card=card)
app = FastAPI()
add_a2a_routes_to_fastapi(app, agent_card_routes=create_agent_card_routes(agent_card=card),
                          rest_routes=create_rest_routes(request_handler=handler))
