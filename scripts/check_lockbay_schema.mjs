import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const ts = require("typescript");
const schemas = JSON.parse(execFileSync(process.argv[2], ["--print-schema"], { encoding: "utf8" }));
const contracts = new Map();

// Look through the readonly/nullish wrappers, but only accept literal Zod objects.
function findShape(expr) {
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) return;
  const callee = expr.expression;
  if (callee.name.text === "object" && ts.isIdentifier(callee.expression) && callee.expression.text === "z") {
    const obj = expr.arguments[0];
    assert.ok(obj && ts.isObjectLiteralExpression(obj));
    return obj.properties.map((p) => {
      assert.ok(ts.isPropertyAssignment(p) && ts.isIdentifier(p.name));
      return p.name.text;
    });
  }
  return findShape(callee.expression);
}

for (const name of ["workspaces", "requests", "protocol", "workspaceFiles", "designModeSchemas", "personal"]) {
  const path = fileURLToPath(new URL(`../frontend/src/types/${name}.ts`, import.meta.url));
  const doc = ts.createSourceFile(path, fs.readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  for (const stmt of doc.statements.filter(ts.isVariableStatement)) {
    for (const decl of stmt.declarationList.declarations) {
      const keys = decl.initializer && findShape(decl.initializer);
      if (keys) contracts.set(decl.name.getText(doc), keys.sort());
    }
  }
}

const pairs = [
  [schemas.discovery, "DiscoverySchema"],
  [schemas.discovery.$defs.Agent, "PersonalAgentSchema"],
  [schemas.servers, "ServersSchema"],
  [schemas.servers.$defs.Server, "ServerSchema"],
  [schemas.jobs, "JobsSchema"],
  [schemas.jobs.$defs.Job, "JobSchema"],
  [schemas.records, "RecordsSchema"],
  [schemas.memory_record, "MemoryRecordSchema"],
  [schemas.memory_record.$defs.Provenance, "ProvenanceSchema"],
  [schemas.deleted_record, "DeletedRecordSchema"],
  [schemas.health, "HealthResponseSchema"],
  [schemas.health.$defs.WorkspaceInfo, "WorkspaceInfoSchema"],
  [schemas.health.$defs.MetadataVersion, "MetadataVersion"],
  [schemas.snapshot, "WorkspacesSnapshotResponseSchema"],
  [schemas.snapshot.$defs.Summary, "WorkspaceSummarySchema"],
  [schemas.close, "CloseWorkspaceResponseSchema"],
  [schemas.agents, "AgentsSnapshotResponseSchema"],
  [schemas.agents.$defs.AgentSlot, "AgentSlotStateSchema"],
  [schemas.listing, "WorkspaceFilesResponseSchema"],
  [schemas.listing.$defs.Entry, "WorkspaceFileEntrySchema"],
  [schemas.preview, "WorkspaceFilePreviewResponseSchema"],
  [schemas.written, "WriteWorkspaceFileResponseSchema"],
  [schemas.diff, "WorktreeDiffResponseSchema"],
  [schemas.diff.$defs.DiffFile, "DiffFileStatSchema"],
  [schemas.merged, "MergeResultSchema"],
  [schemas.removed, "RemoveWorktreeResponseSchema"],
  [schemas.task, "TaskSpecSchema"],
  [schemas.task.$defs.DesignAssets, "DesignAssetsSchema"],
  [schemas.deleted_task, "DeleteTaskResponseSchema"],
  [schemas.task_log, "TaskLogResponseSchema"],
  [schemas.browse, "DirectoryBrowseResponseSchema"],
  [schemas.browse.$defs.DirectoryEntry, "DirectoryEntrySchema"],
  [schemas.preset, "CliPresetStatusSchema"],
  [schemas.cdp_status, "CdpStatusResponseSchema"],
  [schemas.ports, "PreviewPortsResponseSchema"],
  [schemas.ports.$defs.LocalPort, "LocalPortCandidateSchema"],
  [schemas.killed, "KillAgentResponseSchema"],
  [schemas.approval, "ApprovalRequestSchema"],
  [schemas.schedule_state, "OrchestratorStateResponseSchema"],
  [schemas.preview_session, "PreviewSessionInfoSchema"],
  [schemas.closed_session, "ClosePreviewSessionResponseSchema"],
  [schemas.design_note, "DesignNoteResponseSchema"],
];
for (const [wire, name] of pairs) {
  assert.deepEqual(Object.keys(wire.properties).sort(), contracts.get(name), `${name}: wire field drift`);
  assert.deepEqual([...wire.required].sort(), contracts.get(name), `${name}: response omitted a field`);
}
console.log(`[OK] ${pairs.length} serialized DTO field sets match the frontend.`);
const requests = [[schemas.start, "StartAgentRequestSchema"], [schemas.decision, "ResolveApprovalRequestSchema"], [schemas.schedule_config, "StartOrchestratorRequestSchema"],
  [schemas.new_record, "NewRecordSchema"],
  [schemas.new_session, "CreatePreviewSessionRequestSchema"], [schemas.new_note, "CreateDesignNoteRequestSchema"],
  [schemas.new_note.$defs.Viewport, "DesignViewportSchema"], [schemas.new_note.$defs.Rect, "DesignBoundingRectSchema"], [schemas.new_note.$defs.Hint, "DesignSourceHintSchema"]];
for (const [wire, name] of requests) {
  assert.deepEqual(Object.keys(wire.properties).sort(), contracts.get(name), `${name}: request field drift`);
}
console.log(`[OK] ${requests.length} request and nested DTO field sets match the frontend.`);
