"""Python 文件体量、类继承与方法预算、顶层不可变常量及后端四层单向依赖门禁测试。"""

from __future__ import annotations

import ast
import re
from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType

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
ALLOWED_CLASS_BASES = frozenset({"BaseModel", "StrEnum", "Exception", "Protocol"})
MUTABLE_CALL_NAMES = frozenset({"dict", "list", "set"})
ALLOWED_TOPLEVEL_CALLS = frozenset(
    {
        "frozenset",
        "tuple",
        "MappingProxyType",
        "compile",
        "getattr",
        "Path",
        "resolve",
        "expanduser",
        "Field",
        "ConfigDict",
        "AfterValidator",
        "BeforeValidator",
        "StringConstraints",
        "TypeAdapter",
        "TypeVar",
        "APIRouter",
        "Depends",
        "Header",
        "Query",
    }
)
BACKEND_FORBIDDEN_IMPORTS: Mapping[str, frozenset[str]] = MappingProxyType(
    {
        "models": frozenset(
            {
                "db",
                "core",
                "api",
                "main",
                "fastapi",
                "starlette",
                "aiosqlite",
                "sqlite3",
                "subprocess",
            }
        ),
        "db": frozenset({"core", "api", "main", "fastapi", "starlette", "subprocess"}),
        "core": frozenset({"api", "main", "fastapi", "starlette"}),
        "api": frozenset(
            {"db", "main", "aiosqlite", "sqlite3", "subprocess", "ptyprocess", "winpty"}
        ),
    }
)
RAW_SQL_RE = re.compile(
    r"\b(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b",
    re.IGNORECASE | re.DOTALL,
)
PY_TYPE_IGNORE_RE = re.compile(r"#\s*type:\s*" + "ignore")
TYPE_IGNORE_EXEMPT = frozenset({"backend/core/pty_adapter.py"})


def iter_source_files(base: Path, suffixes: tuple[str, ...]) -> list[Path]:
    if not base.is_dir():
        return []
    return sorted(
        path
        for path in base.rglob("*")
        if path.is_file() and path.suffix in suffixes and not (set(path.parts) & IGNORED_PARTS)
    )


def _python_project_files() -> list[Path]:
    return iter_source_files(REPO_ROOT / "backend", (".py",)) + iter_source_files(
        REPO_ROOT / "scripts", (".py",)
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


def _is_mutable_call(expr: ast.Call) -> bool:
    callee = (
        expr.func.id
        if isinstance(expr.func, ast.Name)
        else (expr.func.attr if isinstance(expr.func, ast.Attribute) else "")
    )
    if callee in MUTABLE_CALL_NAMES or callee not in ALLOWED_TOPLEVEL_CALLS:
        return True
    if callee == "frozenset":
        return False
    if callee == "MappingProxyType":
        target = (
            expr.args[0].values
            if len(expr.args) == 1 and isinstance(expr.args[0], ast.Dict)
            else expr.args
        )
        return any(is_mutable_expr(item) for item in target)
    if isinstance(expr.func, ast.Attribute) and is_mutable_expr(expr.func.value):
        return True
    items = (
        [e for arg in expr.args if isinstance(arg, ast.Tuple) for e in arg.elts]
        if callee == "tuple"
        else expr.args
    )
    return any(is_mutable_expr(item) for item in items)


def is_mutable_expr(expr: ast.expr | None) -> bool:
    if (
        isinstance(expr, ast.Subscript)
        and isinstance(expr.value, ast.Name)
        and expr.value.id == "Annotated"
    ):
        return False
    checks = (
        isinstance(expr, ast.Dict | ast.List | ast.Set | ast.DictComp | ast.ListComp | ast.SetComp),
        isinstance(expr, ast.Tuple) and any(is_mutable_expr(item) for item in expr.elts),
        isinstance(expr, ast.BinOp) and (is_mutable_expr(expr.left) or is_mutable_expr(expr.right)),
        isinstance(expr, ast.Subscript | ast.Attribute) and is_mutable_expr(expr.value),
        isinstance(expr, ast.Call) and _is_mutable_call(expr),
    )
    return any(checks)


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


def test_source_file_line_budgets() -> None:
    ts_files = [
        p
        for p in iter_source_files(REPO_ROOT / "frontend" / "src", (".ts", ".tsx"))
        if not p.name.endswith(".d.ts")
    ]
    for path in [*_python_project_files(), *ts_files]:
        rel = path.relative_to(REPO_ROOT).as_posix()
        line_count = len(path.read_text(encoding="utf-8").splitlines())
        assert line_count <= MAX_FILE_LINES, f"{rel} has {line_count} lines (> {MAX_FILE_LINES})"


def test_python_budgets_inheritance_and_immutability() -> None:
    for path in _python_project_files():
        rel = path.relative_to(REPO_ROOT).as_posix()
        source = path.read_text(encoding="utf-8")
        if rel not in TYPE_IGNORE_EXEMPT:
            assert not PY_TYPE_IGNORE_RE.search(source), f"{rel} uses disallowed type-ignore"
        tree = ast.parse(source, filename=rel)
        for stmt in tree.body:
            val = stmt.value if isinstance(stmt, ast.Assign | ast.AnnAssign) else None
            assert not is_mutable_expr(val), f"{rel}:{stmt.lineno} defines mutable global state"
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                assert _count_public_methods(node) <= MAX_PUBLIC_METHODS, f"{rel}:{node.name}"
                for base in node.bases:
                    base_name = _extract_base_name(base)
                    assert base_name in ALLOWED_CLASS_BASES, f"{rel}:{node.name} -> {base_name}"
            elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
                assert _count_total_params(node) <= MAX_FUNC_ARGS, f"{rel}:{node.name} params"


def test_backend_layer_boundaries() -> None:
    for layer, forbidden in BACKEND_FORBIDDEN_IMPORTS.items():
        for path in iter_source_files(REPO_ROOT / "backend" / layer, (".py",)):
            rel = path.relative_to(REPO_ROOT).as_posix()
            source = path.read_text(encoding="utf-8")
            imports, has_relative = _extract_imports(ast.parse(source, filename=rel))
            assert not has_relative, f"{rel} must use absolute imports instead of relative imports"
            illegal = imports & forbidden
            assert not illegal, f"{rel} imports forbidden modules for {layer}/: {sorted(illegal)}"
            if layer == "api":
                assert "killpg" not in source and "taskkill" not in source, (
                    f"{rel} must not invoke direct process termination in api/"
                )
                assert not RAW_SQL_RE.search(source), f"{rel} must not embed raw SQL in api/"
    main_py = REPO_ROOT / "backend" / "main.py"
    main_src = main_py.read_text(encoding="utf-8")
    main_imports, main_rel = _extract_imports(ast.parse(main_src, filename="backend/main.py"))
    assert not main_rel, "backend/main.py must use absolute imports"
    assert not (main_imports & BACKEND_FORBIDDEN_IMPORTS["api"]), (
        "backend/main.py imports forbidden modules"
    )
    assert not RAW_SQL_RE.search(main_src), "backend/main.py must not embed raw SQL"
