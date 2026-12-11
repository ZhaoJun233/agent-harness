"""The lint policy must apply to every workspace member, not merely exist at its root."""

import tomllib

from tests.test_architecture import REPO_ROOT


def test_workspace_members_inherit_required_lints() -> None:
    root = tomllib.loads((REPO_ROOT / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]
    for lint in ("unwrap_used", "expect_used", "dbg_macro", "todo", "print_stdout"):
        assert root["lints"]["clippy"][lint] == "deny", lint
    for lint in ("dead_code", "unused_imports", "unreachable_pub"):
        assert root["lints"]["rust"][lint] == "deny", lint
    for manifest in [*REPO_ROOT.glob("crates/*/Cargo.toml"), REPO_ROOT / "xtask/Cargo.toml"]:
        data = tomllib.loads(manifest.read_text(encoding="utf-8"))
        assert data.get("lints") == {"workspace": True}, manifest
    assert "src-tauri" in root["exclude"]
