import type { ToolDisplayProjection } from "./tool-result.js";
import type { AgentSession } from "../pi/coding-agent.js";
import type { BlobStore } from "../../sessions/blob-store.js";
import type { ChatSemanticMetadata } from "../../protocol/types.js";
import type { ForkBoundaryAnchor } from "../../sessions/fork-boundary.js";
import { GatewayError } from "../../errors.js";
import { projectTranscriptPage, projectTranscriptPageAfter, type TranscriptPage, type ToolProjectionMetadata } from "./projection.js";

export interface PageSource {
  displayProjection: ToolDisplayProjection;
  assertNoTrustReload(): void;
  runtimeGeneration: string;
  runtime: { session: AgentSession };
  dependencies: { blobs: BlobStore };
  toolMetadata: ReadonlyMap<string, ToolProjectionMetadata>;
  presentationIDs: ReadonlyMap<string, string>;
  toolLabels(): ReadonlyMap<string, string>;
  bashMetadata: ReadonlyMap<string, ToolProjectionMetadata>;
  forkBoundary: ForkBoundaryAnchor | undefined;
  internalWakeSemantic(entryId: string): ChatSemanticMetadata | undefined;
}

export function transcriptPageAfter(source: PageSource,
  after: number,
  expectedPreviousEntryId?: string,
  expectedRuntimeGeneration?: string,
  expectedLeafEntryId?: string,
): TranscriptPage {
  source.assertNoTrustReload();
  if (expectedRuntimeGeneration !== undefined && expectedRuntimeGeneration !== source.runtimeGeneration) {
    throw new GatewayError("conflict", "The session runtime changed while loading history. Refresh the session and try again.", true);
  }
  const leafEntryId = source.runtime.session.sessionManager.getLeafId();
  if (expectedLeafEntryId !== undefined && expectedLeafEntryId !== leafEntryId) {
    throw new GatewayError("conflict", "The session branch changed while loading history. Refresh the session and try again.", true);
  }
  try {
    return {
      ...projectTranscriptPageAfter(source.displayProjection, source.runtime.session.sessionManager, source.dependencies.blobs, after,
        undefined, expectedPreviousEntryId, source.toolMetadata, source.presentationIDs, source.toolLabels(),
        source.bashMetadata, source.forkBoundary),
      runtimeGeneration: source.runtimeGeneration,
      ...(leafEntryId ? { leafEntryId } : {}),
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes("anchor changed")) {
      throw new GatewayError("conflict", "The session branch changed while loading history. Refresh the session and try again.", true);
    }
    throw error;
  }
}

export function transcriptPage(source: PageSource,
  before?: number,
  expectedNextEntryId?: string,
  expectedRuntimeGeneration?: string,
  expectedLeafEntryId?: string,
  branchCut?: import("../pi/coding-agent.js").SessionEntry[],
): TranscriptPage {
  source.assertNoTrustReload();
  if (expectedRuntimeGeneration !== undefined && expectedRuntimeGeneration !== source.runtimeGeneration) {
    throw new GatewayError("conflict", "The session runtime changed while loading history. Refresh the session and try again.", true);
  }
  const leafEntryId = source.runtime.session.sessionManager.getLeafId();
  if (expectedLeafEntryId !== undefined && expectedLeafEntryId !== leafEntryId) {
    throw new GatewayError("conflict", "The session branch changed while loading history. Refresh the session and try again.", true);
  }
  try {
    const page = projectTranscriptPage(source.displayProjection,
        source.runtime.session.sessionManager,
        source.dependencies.blobs,
        before,
        undefined,
        expectedNextEntryId,
        source.toolMetadata,
        source.presentationIDs,
        source.toolLabels(),
        source.bashMetadata,
        source.forkBoundary,
        branchCut,
      );
    return {
      ...page,
      items: page.items.map(item => {
        const semantic = item.kind === "message" && item.role === "user" && !item.semantic?.invocationId
          ? source.internalWakeSemantic(source.presentationIDs.get(item.id) ?? item.id) : undefined;
        return semantic ? { ...item, semantic } : item;
      }),
      runtimeGeneration: source.runtimeGeneration,
      ...(leafEntryId ? { leafEntryId } : {}),
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes("anchor changed")) {
      throw new GatewayError("conflict", "The session branch changed while loading history. Refresh the session and try again.", true);
    }
    throw error;
  }
}
