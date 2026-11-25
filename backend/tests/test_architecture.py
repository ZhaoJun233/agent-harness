"""全仓文件体量、类方法预算、四层单向依赖与零业务 Rust 架构门禁测试。"""

from __future__ import annotations

import ast
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
MAX_FILE_LINES = 250
MAX_PUBLIC_METHODS = 5
MAX_FUNC_ARGS = 5
IGNORED_PARTS = frozenset(
    {
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        "node_modules",
        "dist",
        "build",
        "target",
        ".pytest_cache",
        ".ruff_cache",
        ".harness",
    }
)
PROPERTY_DECORATORS = frozenset({"property", "cached_property"})
ALLOWED_CLASS_BASES = frozenset(
    {"BaseModel", "StrEnum", "Exception", "Protocol", "RuntimeError", "ValueError"}
)
BACKEND_FORBIDDEN_IMPORTS: dict[str, frozenset[str]] = {
    "models": frozenset(
        {"db", "core", "api", "main", "fastapi", "starlette", "aiosqlite", "sqlite3", "subprocess"}
    ),
    "db": frozenset({"core", "api", "main", "fastapi", "starlette", "subprocess"}),
    "core": frozenset({"api", "main", "fastapi", "starlette"}),
    "api": frozenset({"db", "main", "aiosqlite", "sqlite3"}),
}
FRONTEND_FORBIDDEN_LAYERS: dict[str, frozenset[str]] = {
    "types": frozenset({"services", "hooks", "components"}),
    "services": frozenset({"hooks", "components"}),
    "hooks": frozenset({"components"}),
    "components": frozenset({"services"}),
}
ALLOWED_FRONTEND_DIRS = frozenset({"types", "services", "hooks", "components"})
ALLOWED_FRONTEND_ROOT_FILES = frozenset(
    {"App.tsx", "main.tsx", "vite-env.d.ts", "index.css", "App.css"}
)
TS_IMPORT_RE = re.compile(
    r"""(?:from|import)\s*\(?["'](?:(?:\.\.?/)+|@/|src/)([a-zA-Z0-9_-]+)(?:/|["'])"""
)
RAW_SQL_RE = re.compile(
    r"\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b",
    re.IGNORECASE,
)
PY_TYPE_IGNORE_RE = re.compile(r"#\s*type:\s*" + "ignore")
TS_SUPPRESS_RE = re.compile(r"@ts-" + "(?:ignore|expect-error)")
TYPE_IGNORE_EXEMPT = frozenset({"backend/core/pty_adapter.py"})
ALLOWED_RUST_FILES = frozenset({"lib.rs", "main.rs"})
RUST_FORBIDDEN_TOKENS = (
    "#[tauri::" + "command]",
    "std::fs",
    "tokio::fs",
    "rusqlite",
    "sqlx",
    "portable_pty",
)


def _iter_source_files(base: Path, suffixes: tuple[str, ...]) -> list[Path]:
    if not base.is_dir():
        return []
    return sorted(
        path
        for path in base.rglob("*")
        if path.is_file() and path.suffix in suffixes and not (set(path.parts) & IGNORED_PARTS)
    )


def _is_property_method(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for dec in node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id in PROPERTY_DECORATORS:
            return True
        if isinstance(dec, ast.Attribute) and dec.attr in PROPERTY_DECORATORS:
            return True
    return False


def _count_public_methods(cls_node: ast.ClassDef) -> int:
    return sum(
        1
        for item in cls_node.body
        if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef)
        and not item.name.startswith("_")
        and not _is_property_method(item)
    )


def _count_total_params(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    args = fn_node.args
    variadic = int(args.vararg is not None) + int(args.kwarg is not None)
    return len(args.posonlyargs) + len(args.args) + len(args.kwonlyargs) + variadic


def _extract_base_name(expr: ast.expr) -> str:
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        return expr.attr
    if isinstance(expr, ast.Subscript):
        return _extract_base_name(expr.value)
    return ""


def _extract_imports(tree: ast.AST) -> tuple[set[str], bool]:
    imported: set[str] = set()
    has_relative = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0:
                has_relative = True
            elif node.module:
                imported.add(node.module.split(".")[0])
    return imported, has_relative


def _python_project_files() -> list[Path]:
    return _iter_source_files(REPO_ROOT / "backend", (".py",)) + _iter_source_files(
        REPO_ROOT / "scripts", (".py",)
    )


def test_source_file_line_budgets() -> None:
    ts_files = [
        p
        for p in _iter_source_files(REPO_ROOT / "frontend" / "src", (".ts", ".tsx"))
        if not p.name.endswith(".d.ts")
    ]
    for path in [*_python_project_files(), *ts_files]:
        rel = path.relative_to(REPO_ROOT).as_posix()
        line_count = len(path.read_text(encoding="utf-8").splitlines())
        assert line_count <= MAX_FILE_LINES, f"{rel} has {line_count} lines (> {MAX_FILE_LINES})"


def test_python_class_budgets_and_inheritance() -> None:
    for path in _python_project_files():
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in (n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)):
            method_count = _count_public_methods(node)
            assert method_count <= MAX_PUBLIC_METHODS, (
                f"{rel}:{node.lineno} {node.name} has {method_count} public methods"
            )
            for base in node.bases:
                base_name = _extract_base_name(base)
                assert base_name in ALLOWED_CLASS_BASES, (
                    f"{rel}:{node.lineno} {node.name} inherits disallowed base '{base_name}'"
                )


def test_python_function_parameter_budgets() -> None:
    for path in _python_project_files():
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
                count = _count_total_params(node)
                assert count <= MAX_FUNC_ARGS, (
                    f"{rel}:{node.lineno} {node.name} has {count} params (> {MAX_FUNC_ARGS})"
                )


def test_backend_layer_boundaries() -> None:
    for layer, forbidden in BACKEND_FORBIDDEN_IMPORTS.items():
        for path in _iter_source_files(REPO_ROOT / "backend" / layer, (".py",)):
            rel = path.relative_to(REPO_ROOT).as_posix()
            source = path.read_text(encoding="utf-8")
            imports, has_relative = _extract_imports(ast.parse(source, filename=rel))
            assert not has_relative, f"{rel} must use absolute imports instead of relative imports"
            illegal = imports & forbidden
            assert not illegal, f"{rel} imports forbidden modules for {layer}/: {sorted(illegal)}"
            if layer == "api":
                assert "killpg" not in source, f"{rel} must not invoke os.killpg directly in api/"
                assert not RAW_SQL_RE.search(source), f"{rel} must not embed raw SQL in api/"


def test_frontend_layer_boundaries() -> None:
    src_dir = REPO_ROOT / "frontend" / "src"
    if not src_dir.is_dir():
        return
    for entry in src_dir.iterdir():
        allowed = ALLOWED_FRONTEND_DIRS if entry.is_dir() else ALLOWED_FRONTEND_ROOT_FILES
        assert entry.name in allowed, f"Unexpected frontend/src entry: {entry.name}"
    for layer, forbidden in FRONTEND_FORBIDDEN_LAYERS.items():
        for path in _iter_source_files(src_dir / layer, (".ts", ".tsx")):
            rel = path.relative_to(REPO_ROOT).as_posix()
            referenced = set(TS_IMPORT_RE.findall(path.read_text(encoding="utf-8")))
            assert not (referenced & forbidden), f"{rel} violates frontend layer boundary"
    for path in _iter_source_files(src_dir, (".ts", ".tsx")):
        rel = path.relative_to(REPO_ROOT).as_posix()
        source = path.read_text(encoding="utf-8")
        assert not TS_SUPPRESS_RE.search(source), f"{rel} contains banned TS suppression comment"
        if not rel.startswith("frontend/src/services/"):
            assert "fetch(" not in source and "new WebSocket(" not in source, (
                f"{rel} must delegate HTTP/WS calls exclusively to services/"
            )


def test_strict_typing_and_zero_business_rust() -> None:
    for path in _python_project_files():
        rel = path.relative_to(REPO_ROOT).as_posix()
        if rel not in TYPE_IGNORE_EXEMPT:
            assert not PY_TYPE_IGNORE_RE.search(path.read_text(encoding="utf-8")), (
                f"{rel} contains disallowed type-ignore directive"
            )
    fe_dir = REPO_ROOT / "frontend"
    tsconfigs = [p for p in (fe_dir / "tsconfig.json", fe_dir / "tsconfig.app.json") if p.is_file()]
    if tsconfigs:
        combined = "\n".join(p.read_text(encoding="utf-8") for p in tsconfigs)
        assert '"strict": true' in combined, "TypeScript strict mode must be enabled"
        assert '"noUncheckedIndexedAccess": true' in combined, (
            "TypeScript noUncheckedIndexedAccess must be enabled"
        )
    rust_src = REPO_ROOT / "src-tauri" / "src"
    if rust_src.is_dir():
        rust_files = _iter_source_files(rust_src, (".rs",))
        assert {p.name for p in rust_files} <= ALLOWED_RUST_FILES, (
            "src-tauri/src must only contain main.rs and lib.rs"
        )
        for path in rust_files:
            content = path.read_text(encoding="utf-8")
            for token in RUST_FORBIDDEN_TOKENS:
                assert token not in content, f"{path.name} contains forbidden Rust token: {token}"
