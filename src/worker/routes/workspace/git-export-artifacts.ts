import type { ExportFileEntry } from "../../git-export-guard.js";
import { pushInitialCommitToArtifacts } from "../../git-pack-push.js";
import { TWENTY_FOUR_HOURS_MS } from "./workspace-helpers.js";

export interface ProvisionedArtifactsRepo {
  readonly remoteUrl: string;
  readonly headSha: string;
  readonly cloneToken: string;
}

/**
 * Best-effort cleanup of a temporary Cloudflare Artifacts repository.
 */
export async function deleteArtifactsRepoBestEffort(
  artifacts: Artifacts,
  repoName: string,
): Promise<void> {
  try {
    await artifacts.delete(repoName);
  } catch {
    // Best-effort cleanup of temporary repository after failed export or activation.
  }
}

/**
 * Creates a temporary Artifacts repository, pushes the initial commit, mints a
 * read-only clone token, and revokes the temporary write token before returning.
 * If any step after creation fails, deletes the created repository best-effort.
 */
export async function provisionAndPushArtifactsRepo(
  artifacts: Artifacts,
  params: {
    readonly repoName: string;
    readonly threadId: string;
    readonly files: readonly ExportFileEntry[];
    readonly insertNow: number;
  },
): Promise<ProvisionedArtifactsRepo> {
  const created = await artifacts.create(params.repoName, {
    description: "PrismOar thread snapshot (expires in 24h)",
    setDefaultBranch: "main",
  });

  try {
    const pushed = await pushInitialCommitToArtifacts({
      remoteUrl: created.remote,
      writeToken: created.token,
      branch: "main",
      files: params.files,
      message: `PrismOar snapshot (${params.threadId.slice(0, 12)})`,
      timestampSec: Math.floor(params.insertNow / 1000),
    });

    // Mint a read-only clone token and revoke the temporary write token before activating.
    const repo = await artifacts.get(params.repoName);
    let readTokenPlaintext: string;
    try {
      const readTok = await repo.createToken("read", TWENTY_FOUR_HOURS_MS / 1000);
      const revoked = await repo.revokeToken(created.token);
      if (!revoked) {
        throw new Error("Failed to revoke temporary write token.");
      }
      readTokenPlaintext = readTok.plaintext;
    } finally {
      const disposeSymbol = (Symbol as { readonly dispose?: symbol }).dispose;
      if (disposeSymbol !== undefined) {
        const maybeDispose = Reflect.get(repo, disposeSymbol);
        if (typeof maybeDispose === "function") {
          (maybeDispose as () => void).call(repo);
        }
      }
    }

    return {
      remoteUrl: created.remote,
      headSha: pushed.commitSha,
      cloneToken: readTokenPlaintext,
    };
  } catch (err: unknown) {
    await deleteArtifactsRepoBestEffort(artifacts, params.repoName);
    throw err;
  }
}
