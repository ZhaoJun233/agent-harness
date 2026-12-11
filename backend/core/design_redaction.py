"""Remove preview credentials before constructing durable notes or CLI prompts."""

import re

from core.fs_browser import has_sensitive_segment
from models.preview import CreateDesignNoteRequest

SECRET_RE = re.compile(
    r"(?i)\b((?:__harness_preview_token|__harness_preview_auth(?:_\d+)?|access_token|api_key|password)=)"
    r"[^&\s#;\"'<>]+|\b(Bearer\s+)[a-z0-9._~+/-]+=*"
)


def scrub(text: str, secrets: tuple[str, ...]) -> str:
    for key in secrets:
        text = text.replace(key, "[REDACTED]")
    return SECRET_RE.sub(r"\1\2[REDACTED]", text)


def clean_note(req: CreateDesignNoteRequest, keys: tuple[str, ...]) -> CreateDesignNoteRequest:
    hint = req.source_hint
    if hint is not None:
        hidden = has_sensitive_segment(hint.file_name.replace("\\", "/").split("/"))
        hint = hint.model_copy(
            update={
                "file_name": "[REDACTED]" if hidden else scrub(hint.file_name, keys),
                "component_name": scrub(hint.component_name, keys) if hint.component_name else None,
            }
        )
    return req.model_copy(
        update={
            "source_hint": hint,
            "selector": scrub(req.selector, keys),
            "page_url": scrub(req.page_url, keys),
            "user_note": scrub(req.user_note, keys),
            "outer_html": scrub(req.outer_html, keys),
            "text_summary": scrub(req.text_summary, keys),
            "computed_styles": {
                scrub(k, keys): scrub(v, keys) for k, v in req.computed_styles.items()
            },
            "console_errors": tuple(scrub(s, keys) for s in req.console_errors),
        }
    )
