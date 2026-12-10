"""将文档中可机械校验的架构契约、鉴权边界、枚举对齐与依赖红线固化为自动化测试。"""

from __future__ import annotations

import ast
import importlib
import json
import pkgutil
import re
import tomllib
from enum import StrEnum
from typing import cast

from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute
from main import create_app
from pydantic import BaseModel
from tests.test_architecture import REPO_ROOT, iter_source_files

import models
from api.security import allowed_origins_for, verify_client_header, verify_hook_client_header
from models.errors import ErrorCode
from models.schemas import AgentStatus, CliPresetId, RiskLevel, TaskStatus

BANNED_PY_DEPS = frozenset({"langchain", "crewai", "sqlalchemy"})
BANNED_FE_DEPS = frozenset({"redux", "@reduxjs/toolkit", "monaco-editor"})
BANNER_RE = re.compile(r"(?:#|//)\s*={4,}")
JSDOC_TAG_RE = re.compile(r"@param\b|@returns?\b")
PYDOC_SECTION_RE = re.compile(r"^\s*(?:Args|Returns|Raises):\s*$", re.MULTILINE)
MD_LINK_RE = re.compile(r"\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)")
TS_TOPLEVEL_MUTABLE_RE = re.compile(r"^(?:export\s+)?(?:let|var)\s+", re.MULTILINE)


def _collect_dep_calls(dependant: Dependant) -> set[object]:
    calls: set[object] = {dependant.call}
    for sub in dependant.dependencies:
        calls |= _collect_dep_calls(sub)
    return calls


def _extract_ts_enum_values(ts_text: str, schema_name: str) -> set[str]:
    pattern = re.compile(
        rf"export\s+const\s+{re.escape(schema_name)}\s*=\s*z\.enum\(\s*\[(.*?)\]\s*\)",
        re.DOTALL,
    )
    match = pattern.search(ts_text)
    assert match is not None, f"Missing {schema_name} in frontend/src/types/protocol.ts"
    return set(re.findall(r'"([^"]+)"', match.group(1)))


def _is_websocket_decorator(dec: ast.expr) -> bool:
    if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute):
        return dec.func.attr == "websocket"
    return False


def _calls_verify_ws_origin(fn_node: ast.AsyncFunctionDef) -> bool:
    for node in ast.walk(fn_node):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "verify_ws_origin"
        ):
            return True
    return False


def test_backend_models_are_frozen() -> None:
    non_frozen: list[str] = []
    for modinfo in pkgutil.iter_modules(models.__path__, "models."):
        mod = importlib.import_module(modinfo.name)
        for name, obj in vars(mod).items():
            if (
                isinstance(obj, type)
                and issubclass(obj, BaseModel)
                and obj is not BaseModel
                and obj.__module__ == modinfo.name
                and obj.model_config.get("frozen") is not True
            ):
                non_frozen.append(f"{modinfo.name}.{name}")
    assert not non_frozen, f"Mutable Pydantic models found: {non_frozen}"


def test_all_api_routes_enforce_client_auth() -> None:
    app = create_app(REPO_ROOT)
    unprotected: list[tuple[str, list[str]]] = []
    for route in app.routes:
        if not isinstance(route, APIRoute) or not route.path.startswith("/api/"):
            continue
        if route.path == "/api/health" and route.methods == {"GET"}:
            continue
        dep_calls = _collect_dep_calls(route.dependant)
        if verify_client_header not in dep_calls and verify_hook_client_header not in dep_calls:
            unprotected.append((route.path, sorted(route.methods or ())))
    assert not unprotected, f"/api/* routes missing client header guard: {unprotected}"


def test_ws_routes_enforce_origin_check() -> None:
    ws_path = REPO_ROOT / "backend" / "api" / "ws.py"
    tree = ast.parse(ws_path.read_text(encoding="utf-8"), filename="backend/api/ws.py")
    ws_handlers = [
        node
        for node in tree.body
        if isinstance(node, ast.AsyncFunctionDef)
        and any(_is_websocket_decorator(dec) for dec in node.decorator_list)
    ]
    assert ws_handlers, "Expected at least one websocket endpoint in backend/api/ws.py"
    missing = [node.name for node in ws_handlers if not _calls_verify_ws_origin(node)]
    assert not missing, f"WebSocket handlers missing verify_ws_origin: {missing}"


def test_cors_forbids_wildcard_and_null_origin() -> None:
    for allow_dev in (False, True):
        origins = allowed_origins_for(allow_dev)
        assert "*" not in origins
        assert "null" not in origins
        assert all(origin.startswith(("tauri://", "http://", "https://")) for origin in origins)


def test_banned_dependencies_in_manifests() -> None:
    pyproject = tomllib.loads(
        (REPO_ROOT / "backend" / "pyproject.toml").read_text(encoding="utf-8")
    )
    project = cast(dict[str, object], pyproject.get("project", {}))
    deps = cast(list[str], project.get("dependencies", []))
    dep_groups = cast(dict[str, list[str]], pyproject.get("dependency-groups", {}))
    all_py_specs = [*deps, *(item for group in dep_groups.values() for item in group)]
    for spec in all_py_specs:
        pkg = re.split(r"[<>=!~;\[\s]", spec.strip(), maxsplit=1)[0].lower()
        assert pkg not in BANNED_PY_DEPS, f"Banned Python dependency in pyproject.toml: {spec}"

    pkg_data = cast(
        dict[str, object],
        json.loads((REPO_ROOT / "frontend" / "package.json").read_text(encoding="utf-8")),
    )
    for section in ("dependencies", "devDependencies"):
        entries = cast(dict[str, str], pkg_data.get(section, {}))
        for banned in BANNED_FE_DEPS:
            assert banned not in entries, f"Banned frontend dependency in package.json: {banned}"


def test_backend_frontend_enum_parity() -> None:
    proto_text = (REPO_ROOT / "frontend" / "src" / "types" / "protocol.ts").read_text(
        encoding="utf-8"
    )
    pairs: tuple[tuple[type[StrEnum], str], ...] = (
        (ErrorCode, "ErrorCodeSchema"),
        (TaskStatus, "TaskStatusSchema"),
        (AgentStatus, "AgentStatusSchema"),
        (RiskLevel, "RiskLevelSchema"),
        (CliPresetId, "CliPresetIdSchema"),
    )
    for py_enum, ts_schema in pairs:
        expected = {member.value for member in py_enum}
        actual = _extract_ts_enum_values(proto_text, ts_schema)
        assert actual == expected, f"Enum drift for {ts_schema}: py={expected} vs ts={actual}"


def test_no_boilerplate_docstrings_or_banner_comments() -> None:
    py_files = iter_source_files(REPO_ROOT / "backend", (".py",)) + iter_source_files(
        REPO_ROOT / "scripts", (".py",)
    )
    ts_files = iter_source_files(REPO_ROOT / "frontend" / "src", (".ts", ".tsx"))
    violations: list[str] = []
    for path in [*py_files, *ts_files]:
        rel = path.relative_to(REPO_ROOT).as_posix()
        text = path.read_text(encoding="utf-8")
        if BANNER_RE.search(text):
            violations.append(f"{rel}: banner divider comment")
        if path.suffix in {".ts", ".tsx"} and JSDOC_TAG_RE.search(text):
            violations.append(f"{rel}: JSDoc @param/@returns boilerplate")
        if path.suffix == ".py" and PYDOC_SECTION_RE.search(text):
            violations.append(f"{rel}: Python Args/Returns/Raises boilerplate")
    assert not violations, f"Disallowed boilerplate comments: {violations}"


def test_frontend_services_no_mutable_module_bindings() -> None:
    svc_dir = REPO_ROOT / "frontend" / "src" / "services"
    violations: list[str] = []
    for path in iter_source_files(svc_dir, (".ts", ".tsx")):
        rel = path.relative_to(REPO_ROOT).as_posix()
        text = path.read_text(encoding="utf-8")
        if TS_TOPLEVEL_MUTABLE_RE.search(text):
            violations.append(rel)
    assert not violations, f"Mutable top-level bindings in services/: {violations}"


def test_tracked_markdown_relative_links_valid() -> None:
    docs = sorted(REPO_ROOT.glob("*.md"))
    docs_dir = REPO_ROOT / "docs"
    if docs_dir.is_dir():
        docs.extend(sorted(p for p in docs_dir.rglob("*.md") if "plans" not in p.parts))
    broken: list[tuple[str, str]] = []
    for doc_path in docs:
        rel_doc = doc_path.relative_to(REPO_ROOT).as_posix()
        for target in MD_LINK_RE.findall(doc_path.read_text(encoding="utf-8")):
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            if not (doc_path.parent / target).resolve().exists():
                broken.append((rel_doc, target))
    assert not broken, f"Broken relative Markdown links: {broken}"


def test_api_never_reaches_through_core_to_db_layer() -> None:
    # Ablation recurring failure: exposing @property def db on core services to bypass api->db ban
    core_leaks: list[str] = []
    for path in iter_source_files(REPO_ROOT / "backend" / "core", (".py",)):
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                for item in node.body:
                    if isinstance(item, ast.FunctionDef) and item.name == "db":
                        core_leaks.append(f"{rel}:{node.name}.db")
    assert not core_leaks, f"Core services must not expose .db property to api/: {core_leaks}"

    api_leaks: list[str] = []
    for path in iter_source_files(REPO_ROOT / "backend" / "api", (".py",)):
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and node.attr == "db":
                api_leaks.append(f"{rel}:{node.lineno}")
    assert not api_leaks, f"api/ must not access .db through core objects: {api_leaks}"
