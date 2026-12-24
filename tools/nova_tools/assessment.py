"""Identify technical evidence without judging a game's creative or playable quality."""


def run_coverage(result):
    """Keep unknown measurements distinct from an observed zero."""
    replay = result.get("replay") or {}
    return {"frames": result.get("frames"), "simulation_frames": result.get("sim_frames"),
            "replay_events_queued": replay.get("events_queued"), "replay_events_frame_ack": replay.get("events_frame_ack"),
            "assertions_executed": replay.get("checks"),
            "assertions_failed": replay.get("failed"), "replay_complete": replay.get("complete"),
            "audio_usage": result.get("audio_usage")}


def technical_assessment():
    """Return a fresh boundary statement for machine-readable diagnostic evidence."""
    return {
        "scope": "technical-engineering",
        "product_quality_assessed": False,
        "product_quality_reviewer": "working-model",
    }
