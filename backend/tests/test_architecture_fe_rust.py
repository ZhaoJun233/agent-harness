"""前端四层单向依赖、TSConfig 严格模式、零业务 Rust 与禁用依赖黑名单门禁测试。"""

from __future__ import annotations

import re
from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType

from pydantic import BaseModel, ConfigDict
from tests.test_architecture import REPO_ROOT, iter_source_files


class _CompilerOpts(BaseModel):
    model_config = ConfigDict(frozen=True)

    strict: bool | None = None
    noUncheckedIndexedAccess: bool | None = None


class _TsConfigDoc(BaseModel):
    model_config = ConfigDict(frozen=True)

    extends: str | None = None
    compilerOptions: _CompilerOpts | None = None


FRONTEND_FORBIDDEN_LAYERS: Mapping[str, frozenset[str]] = MappingProxyType(
    {
        "types": frozenset({"services", "hooks", "components"}),
        "services": frozenset({"hooks", "components"}),
        "hooks": frozenset({"components"}),
        "components": frozenset({"services"}),
    }
)
ALLOWED_FRONTEND_DIRS = frozenset({"types", "services", "hooks", "components"})
ALLOWED_FRONTEND_ROOT_FILES = frozenset(
    {"App.tsx", "main.tsx", "vite-env.d.ts", "index.css", "App.css"}
)
TS_IMPORT_RE = re.compile(
    r"""(?:from|import)\s*\(?\s*["'`](?:(?:\.\.?/)+|@/|src/)?(types|services|hooks|components|[a-zA-Z0-9_-]+)(?:/|["'`])"""
)
DIRECT_IO_RE = re.compile(r"\bfetch\s*\(|\bnew\s+(?:(?:window|globalThis)\.)?WebSocket\s*\(")
TS_SUPPRESS_RE = re.compile(r"@ts-" + "(?:ignore|expect-error|nocheck)")
JSONC_TOKEN_RE = re.compile(r'"(?:\\.|[^"\\])*"|(//[^\n]*|/\*.*?\*/)', re.DOTALL)
TRAILING_COMMA_RE = re.compile(r",\s*([}\]])")
ALLOWED_RUST_REL_PATHS = frozenset({"lib.rs", "main.rs"})
RUST_FORBIDDEN_TOKENS = (
    "#[tauri::" + "command]",
    "#[" + "command]",
    "invoke_handler",
    "generate_handler",
    "std::fs",
    "tokio::fs",
    "std::process::Command",
    "tokio::process",
    "std::net",
    "tokio::net",
    "rusqlite",
    "sqlx",
    "portable_pty",
    "reqwest",
)
RUST_STD_PROCESS_DISALLOWED_RE = re.compile(
    r"\bstd::process(?:::(?!id\s*\(\s*\))|\b(?!::id\s*\(\s*\)))"
)
RUST_MAX_FILE_LINES = 250
BANNED_CARGO_DEPS = (
    "rusqlite",
    "sqlx",
    "portable-pty",
    "reqwest",
    "tauri-plugin-fs",
    "tauri-plugin-sql",
)
BANNED_FE_DEPS = ("redux", "@reduxjs/toolkit")


def _strip_jsonc(raw: str) -> str:
    no_comments = JSONC_TOKEN_RE.sub(lambda m: "" if m.group(1) else m.group(0), raw)
    return TRAILING_COMMA_RE.sub(r"\1", no_comments)


def parse_tsconfig_doc(path: Path) -> _TsConfigDoc:
    return _TsConfigDoc.model_validate_json(_strip_jsonc(path.read_text(encoding="utf-8")))


def _resolve_extends_path(cfg_path: Path, extends_ref: str) -> Path | None:
    if not extends_ref.startswith("."):
        return None
    target = (cfg_path.parent / extends_ref).resolve()
    if target.is_file():
        return target
    if target.suffix != ".json":
        json_target = target.with_suffix(".json")
        if json_target.is_file():
            return json_target
    return None


def resolve_effective_opts(cfg_path: Path, seen: frozenset[Path] = frozenset()) -> _CompilerOpts:
    resolved = cfg_path.resolve()
    if resolved in seen:
        return _CompilerOpts()
    doc = parse_tsconfig_doc(resolved)
    base_opts = _CompilerOpts()
    if doc.extends:
        parent = _resolve_extends_path(resolved, doc.extends)
        if parent is not None:
            base_opts = resolve_effective_opts(parent, seen | {resolved})
    child_opts = doc.compilerOptions or _CompilerOpts()
    return _CompilerOpts(
        strict=base_opts.strict if child_opts.strict is None else child_opts.strict,
        noUncheckedIndexedAccess=(
            base_opts.noUncheckedIndexedAccess
            if child_opts.noUncheckedIndexedAccess is None
            else child_opts.noUncheckedIndexedAccess
        ),
    )


def _assert_frontend_entries_valid(src_dir: Path) -> None:
    for entry in src_dir.iterdir():
        allowed = ALLOWED_FRONTEND_DIRS if entry.is_dir() else ALLOWED_FRONTEND_ROOT_FILES
        assert entry.name in allowed, f"Unexpected frontend/src entry: {entry.name}"
        if entry.is_file() and entry.suffix in {".ts", ".tsx"}:
            root_refs = set(TS_IMPORT_RE.findall(entry.read_text(encoding="utf-8")))
            assert "services" not in root_refs, f"{entry.name} must not import services/ directly"


def test_frontend_layer_boundaries_and_banned_packages() -> None:
    fe_dir = REPO_ROOT / "frontend"
    pkg_json = fe_dir / "package.json"
    if pkg_json.is_file():
        pkg_text = pkg_json.read_text(encoding="utf-8")
        for banned in BANNED_FE_DEPS:
            assert f'"{banned}"' not in pkg_text, f"Banned frontend package detected: {banned}"
    src_dir = fe_dir / "src"
    if not src_dir.is_dir():
        return
    _assert_frontend_entries_valid(src_dir)
    for layer, forbidden in FRONTEND_FORBIDDEN_LAYERS.items():
        for path in iter_source_files(src_dir / layer, (".ts", ".tsx")):
            rel = path.relative_to(REPO_ROOT).as_posix()
            referenced = set(TS_IMPORT_RE.findall(path.read_text(encoding="utf-8")))
            assert not (referenced & forbidden), f"{rel} violates frontend layer boundary"
    for path in iter_source_files(src_dir, (".ts", ".tsx")):
        rel = path.relative_to(REPO_ROOT).as_posix()
        source = path.read_text(encoding="utf-8")
        assert not TS_SUPPRESS_RE.search(source), f"{rel} contains banned TS suppression comment"
        if not rel.startswith("frontend/src/services/"):
            assert not DIRECT_IO_RE.search(source), (
                f"{rel} must delegate HTTP/WS calls exclusively to services/"
            )


def test_tsconfig_strictness() -> None:
    fe_dir = REPO_ROOT / "frontend"
    if not (fe_dir / "src").is_dir():
        return
    tsconfigs = [p for p in (fe_dir / "tsconfig.json", fe_dir / "tsconfig.app.json") if p.is_file()]
    assert tsconfigs, "frontend/tsconfig.json is required when frontend/src exists"
    for cfg_path in tsconfigs:
        opts = parse_tsconfig_doc(cfg_path).compilerOptions
        if opts is not None:
            assert opts.strict is not False, f"{cfg_path.name} disables strict mode"
            assert opts.noUncheckedIndexedAccess is not False, (
                f"{cfg_path.name} disables noUncheckedIndexedAccess"
            )
    app_cfg = fe_dir / "tsconfig.app.json"
    active_cfg = app_cfg if app_cfg.is_file() else fe_dir / "tsconfig.json"
    effective = resolve_effective_opts(active_cfg)
    assert effective.strict is True and effective.noUncheckedIndexedAccess is True, (
        f"{active_cfg.name} must resolve strict and noUncheckedIndexedAccess to true"
    )


def test_tauri_zero_business_rust() -> None:
    tauri_dir = REPO_ROOT / "src-tauri"
    cargo_toml = tauri_dir / "Cargo.toml"
    if cargo_toml.is_file():
        cargo_text = cargo_toml.read_text(encoding="utf-8")
        for dep in BANNED_CARGO_DEPS:
            assert dep not in cargo_text, f"Cargo.toml contains banned business dependency: {dep}"
        cap_path = tauri_dir / "capabilities" / "default.json"
        assert cap_path.is_file(), "src-tauri/capabilities/default.json is required"
        cap_text = cap_path.read_text(encoding="utf-8")
        assert '"core:window:allow-close"' in cap_text
        assert '"core:window:allow-destroy"' in cap_text
        conf_path = tauri_dir / "tauri.conf.json"
        assert conf_path.is_file(), "src-tauri/tauri.conf.json is required"
        assert '"binaries/agent-harness-backend"' in conf_path.read_text(encoding="utf-8")
    rust_src = tauri_dir / "src"
    if not rust_src.is_dir():
        return
    rust_files = iter_source_files(rust_src, (".rs",))
    rels = {p.relative_to(rust_src).as_posix() for p in rust_files}
    assert rels <= ALLOWED_RUST_REL_PATHS, f"Disallowed Rust files under src-tauri/src: {rels}"
    for path in rust_files:
        content = path.read_text(encoding="utf-8")
        line_count = len(content.splitlines())
        assert line_count <= RUST_MAX_FILE_LINES, f"{path.name} exceeds {RUST_MAX_FILE_LINES} lines"
        assert not RUST_STD_PROCESS_DISALLOWED_RE.search(content), (
            f"{path.name} uses disallowed std::process item (only std::process::id() is allowed)"
        )
        for token in RUST_FORBIDDEN_TOKENS:
            assert token not in content, f"{path.name} contains forbidden Rust token: {token}"
