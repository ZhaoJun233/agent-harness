"""Frontend boundaries, Tauri shell capabilities and Lockbay workspace isolation."""

from __future__ import annotations

import asyncio
import json
import re
import tomllib
from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType
from typing import cast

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
ALLOWED_RUST_REL_PATHS = frozenset({"lib.rs", "main.rs", "daemon_bootstrap.rs"})
ALLOWED_CARGO_DEPS = frozenset({"tauri", "tauri-plugin-shell"})
ALLOWED_CARGO_BUILD_DEPS = frozenset({"tauri-build"})
RUST_FORBIDDEN_PATTERNS = (
    re.compile(r"#\[\s*(?:tauri\s*::\s*)?command\b"),
    re.compile(r"\b(?:invoke_handler|generate_handler)\b"),
    re.compile(r"\b(?:std|tokio)\s*::\s*(?:fs|net)\b"),
    re.compile(r"\btokio\s*::\s*process\b"),
    re.compile(r"\buse\s+(?:::\s*)?(?:std|tokio)\s*::\s*\{[^}]*\b(?:fs|net|process)\b"),
    re.compile(r"\b(?:rusqlite|sqlx|portable_pty|reqwest)\b"),
    re.compile(r"\b(?:axum|tonic|warp|ptyprocess)\b|\bSELECT\s+.+?\s+FROM\b", re.I | re.S),
)
RUST_STD_PROCESS_DISALLOWED_RE = re.compile(
    r"\bstd\s*::\s*process(?:\s*::\s*(?!id\s*\(\s*\))|\b(?!\s*::\s*id\s*\(\s*\)))"
)
RUST_MAX_FILE_LINES = 250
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


def _assert_no_shell_perms(perms: object, source: str) -> None:
    assert isinstance(perms, list), f"{source} capabilities permissions must be a list"
    for entry in cast(list[object], perms):
        if isinstance(entry, str):
            ident = entry
        elif isinstance(entry, dict):
            ident = str(cast(dict[str, object], entry).get("identifier", ""))
        else:
            ident = ""
        assert not ident.startswith("shell:"), f"{source} grants WebView shell permission: {ident}"


def assert_tauri_configs_valid(tauri_dir: Path) -> None:
    cargo_data = tomllib.loads((tauri_dir / "Cargo.toml").read_text(encoding="utf-8"))
    workspace_deps = cargo_data.get("workspace", {}).get("dependencies", {})
    for scope in (cargo_data, *cargo_data.get("target", {}).values()):
        for table, entries in scope.items():
            kind = table.replace("_", "-")
            if kind not in {"dependencies", "dev-dependencies", "build-dependencies"}:
                continue
            allowed = (
                ALLOWED_CARGO_BUILD_DEPS if kind == "build-dependencies" else ALLOWED_CARGO_DEPS
            )
            for alias, spec in entries.items():
                if not isinstance(spec, str) and spec.get("workspace") is True:
                    assert alias in workspace_deps, f"Unresolved workspace dep: {alias}"
                    spec = workspace_deps[alias]
                package = alias if isinstance(spec, str) else spec.get("package", alias)
                assert package in allowed, f"Disallowed Cargo {table}: {alias} -> {package}"
    cap_dir = tauri_dir / "capabilities"
    cap_path = cap_dir / "default.json"
    assert cap_path.is_file(), "src-tauri/capabilities/default.json is required"
    default_perms = json.loads(cap_path.read_text(encoding="utf-8")).get("permissions", [])
    str_perms = {item for item in default_perms if isinstance(item, str)}
    assert {"core:default", "core:window:allow-close", "core:window:allow-destroy"} <= str_perms
    for path in sorted(cap_dir.rglob("*")):
        if not path.is_file():
            continue
        assert path.suffix in {".json", ".toml"}, f"Unexpected capability file: {path.name}"
        raw = path.read_text(encoding="utf-8")
        cap_doc = json.loads(raw) if path.suffix == ".json" else tomllib.loads(raw)
        _assert_no_shell_perms(cap_doc.get("permissions", []), path.name)
    conf_path = tauri_dir / "tauri.conf.json"
    assert conf_path.is_file(), "src-tauri/tauri.conf.json is required"
    conf_data = json.loads(conf_path.read_text(encoding="utf-8"))
    for inline_cap in conf_data.get("app", {}).get("security", {}).get("capabilities", []):
        _assert_no_shell_perms(inline_cap.get("permissions", []), "tauri.conf.json")
    external_bins = conf_data.get("bundle", {}).get("externalBin", [])
    assert "binaries/agent-harness-backend" in external_bins
    csp = conf_data.get("app", {}).get("security", {}).get("csp", "")
    assert isinstance(csp, str) and "http://ipc.localhost" in csp and "127.0.0.1:18420" in csp


def test_tauri_thin_shell() -> None:
    tauri_dir = REPO_ROOT / "src-tauri"
    assert_tauri_configs_valid(tauri_dir)
    rust_src = tauri_dir / "src"
    rust_files = iter_source_files(rust_src, (".rs",))
    rels = {p.relative_to(rust_src).as_posix() for p in rust_files}
    assert rels <= ALLOWED_RUST_REL_PATHS, f"Disallowed Rust files under src-tauri/src: {rels}"
    build_rs = tauri_dir / "build.rs"
    all_rust = [*rust_files, build_rs] if build_rs.is_file() else rust_files
    for path in all_rust:
        content = path.read_text(encoding="utf-8")
        if path.name == "daemon_bootstrap.rs":
            # Only the bootstrap module may read a credential or probe a loopback socket.
            content = re.sub(
                r"\bstd::(?:fs::read_to_string|net::TcpStream)\b", "bootstrap_io", content
            )
        line_count = len(content.splitlines())
        assert line_count <= RUST_MAX_FILE_LINES, f"{path.name} exceeds {RUST_MAX_FILE_LINES} lines"
        assert not RUST_STD_PROCESS_DISALLOWED_RE.search(content), (
            f"{path.name} uses disallowed std::process item (only std::process::id() is allowed)"
        )
        for pattern in RUST_FORBIDDEN_PATTERNS:
            assert not pattern.search(content), f"{path.name} matches forbidden Rust pattern"


async def test_lockbay_workspace_dependency_direction_and_budgets() -> None:
    proc = await asyncio.create_subprocess_exec("cargo", "xtask", "arch", cwd=REPO_ROOT)
    assert await proc.wait() == 0, "cargo xtask arch rejected the Rust workspace"
