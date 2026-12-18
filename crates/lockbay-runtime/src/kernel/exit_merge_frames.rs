use serde_json::Value;

/// 协议终帧分类：成功终帧、明确失败的协议终帧、未观察到终帧。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TerminalFrameOutcome {
    None,
    Success,
    Failed,
}

/// 识别各 Provider 协议终帧并区分成功/失败；纯文本降级行不作终帧。
pub(crate) fn terminal_frame_outcome(preset_id: &str, line: &str) -> TerminalFrameOutcome {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return TerminalFrameOutcome::None;
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return TerminalFrameOutcome::None;
    };
    let Some(kind) = value.get("type").and_then(Value::as_str) else {
        return TerminalFrameOutcome::None;
    };
    let matched = match preset_id {
        "codex" => matches!(kind, "turn.completed" | "turn.failed"),
        "claude" | "gemini" | "custom" | "shell" => kind == "result",
        _ => matches!(kind, "result" | "turn.completed" | "turn.failed"),
    };
    if !matched {
        return TerminalFrameOutcome::None;
    }
    if kind == "turn.failed" || frame_reports_error(&value) {
        TerminalFrameOutcome::Failed
    } else {
        TerminalFrameOutcome::Success
    }
}

fn frame_reports_error(value: &Value) -> bool {
    if value.get("is_error").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    value
        .get("subtype")
        .and_then(Value::as_str)
        .is_some_and(|s| s != "success" && s.starts_with("error"))
}

/// 仅成功终帧返回 true；旧 bool 监控路径借此对失败终帧 fail-closed。
#[cfg(test)]
pub(crate) fn is_terminal_frame(preset_id: &str, line: &str) -> bool {
    terminal_frame_outcome(preset_id, line) == TerminalFrameOutcome::Success
}

pub(crate) fn verdict_satisfied(kind_is_reviewer: bool, verdict_present: bool) -> bool {
    !kind_is_reviewer || verdict_present
}
