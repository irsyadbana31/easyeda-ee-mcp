"""AGY `run_workflow` script: 0-Lock Parallel PCB Audit & Patch Pipeline.

All specialist agents operate concurrently on a local `board_snapshot.json`
without touching the serial `oaslananka` EasyEDA bridge. Once merged and
simulated to 0 errors, the compiled `oaslananka` calls are replayed serially
with idempotency journaling and on-disk artifact verification.
"""

import json
from pathlib import Path

snapshot_path = Path(args["snapshot_path"])
snapshot_text = snapshot_path.read_text(encoding="utf-8")

PATCH_PLAN_SCHEMA = {
    "type": "object",
    "required": ["agentRole", "boardUuid", "operations"],
    "properties": {
        "agentRole": {"type": "string"},
        "boardUuid": {"type": "string"},
        "operations": {
            "type": "array",
            "items": {"type": "object"},
        },
    },
}

phase("1. Deterministic Sidecar Audit (0 LLM tokens)")
audit_raw = await call_tool(
    "sidecar_audit_snapshot",
    snapshot=json.loads(snapshot_text),
    checkLiveStock=True,
    minStock=20,
)
log("Initial audit completed")

phase("2. Parallel Specialist Agents (0 Bridge Lock)")
roles = [
    (
        "BOM_Protection_Agent",
        "Fix BOM_VALUE_MPN_MISMATCH, BOM_OUT_OF_STOCK, and missing ESD/reverse-polarity/test-point parts using swap_bom_part and add_component.",
    ),
    (
        "RF_EMC_Placement_Agent",
        "Fix PCB_COURTYARD_OVERLAP, PCB_PASSIVE_PARADE_DECOUPLING, PCB_ANTENNA_LATERAL_KEEPOUT, and missing fiducials/mounting holes using move_component, add_keepout, and add_component.",
    ),
    (
        "Routing_DFM_Agent",
        "Fix PCB_ACUTE_OR_90_TRACE (miter 90° to 2x45°) and PCB_TRACE_UNDERWIDTH (respecting 0.5oz inner layers) using replace_track.",
    ),
]


def make_agent(role_name, instruction):
    prompt = (
        f"You are {role_name}. DO NOT call any easyeda_* bridge tools.\n"
        f"Board snapshot:\n{snapshot_text}\n\n"
        f"Sidecar audit findings:\n{audit_raw}\n\n"
        f"Task: {instruction}\n"
        "Return a valid PatchPlan JSON matching the schema."
    )
    return agent(prompt, PATCH_PLAN_SCHEMA, role=role_name, model="flash")


plans = await parallel(roles, lambda r: make_agent(r[0], r[1]))

phase("3. Merge & Simulate Parallel Patches in RAM")
sim_raw = await call_tool(
    "sidecar_merge_and_simulate_patches",
    snapshot=json.loads(snapshot_text),
    plans=plans,
)
log("Simulation summary:", sim_raw[:800])
sim_raw
