import { randomBytes, randomUUID } from "node:crypto";
import { teamRoleScopes, type TeamRole } from "../../cloud-team.ts";
import { CLOUD_TEAM_MEMBER_LEFT_PATH } from "../../routes/cloud-signed.ts";
import { resolveDeletionAlert } from "./alerts.ts";
import {
  createDeletionRunner,
  requestDeletion,
  type DeletionAlert,
  type DeletionRunner,
} from "./deletion.ts";
import { FLY_HOME_VOLUME_GB, type FlyClient } from "./fly.ts";
import type { InviteStore } from "./invites.ts";
import type { NonceStore } from "./nonce-store.ts";
import { planFlags, type PlanId } from "./plans.ts";
import { mintBootstrapSecret, signAdminRequest } from "./signer.ts";
import type { WorkspaceRecord, WorkspaceStore } from "./store.ts";
import type { TenantStore } from "./tenant.ts";

export type AdminConfig = {
  adminUrl: string;
  flyOrg: string;
  flyRegion: string;
  machineImage: string;
  fly: FlyClient;
  store: WorkspaceStore;
  nonces: NonceStore;
  /** Signed machine HTTP for health/power/pairing. Tests inject a fake. */
  machineFetch?: typeof fetch;
  now?: () => number;
  tenant?: TenantStore;
  invites?: InviteStore;
  deletionAlert?: DeletionAlert;
  deletionWorkerId?: string;
  alertFetch?: typeof fetch;
};

export type CreateWorkspaceInput = {
  plan: PlanId;
  ownerEmail?: string;
  teamId?: string;
  teamName?: string;
  /** Idempotent create key — same requestId never makes a second Fly app. */
  requestId?: string;
  /** Staging run ownership id written to Fly secrets ASAP after createApp (cleanup marker). */
  stagingRunId?: string;
};

/** Surface undici/node fetch cause (code, hostname) — "fetch failed" alone is useless. */
export function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message];
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const c = cause as { code?: string; errno?: string; hostname?: string; address?: string; message?: string };
    if (c.code || c.errno) parts.push(`code=${c.code ?? c.errno}`);
    if (c.hostname) parts.push(`hostname=${c.hostname}`);
    if (c.address) parts.push(`address=${c.address}`);
    if (c.message && c.message !== error.message) parts.push(`causeMessage=${c.message}`);
  } else if (cause != null) {
    parts.push(`cause=${String(cause)}`);
  }
  return parts.join(" ");
}

export function createAdminServices(config: AdminConfig) {
  const { nonces } = config;
  const machineFetch = config.machineFetch ?? fetch;
  const now = config.now ?? Date.now;

  const deletionAlert = resolveDeletionAlert({
    alert: config.deletionAlert,
    fetchImpl: config.alertFetch,
    now,
  });
  const deletionRunner: DeletionRunner = createDeletionRunner({
    store: config.store,
    fly: config.fly,
    tenant: config.tenant,
    invites: config.invites,
    now,
    alert: deletionAlert,
    workerId: config.deletionWorkerId,
  });

  async function createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    const flags = planFlags(input.plan);
    if (!flags) throw Object.assign(new Error("unknown_plan"), { status: 400 });
    if (flags.role === "team" && (!input.teamId || !input.teamName)) {
      throw Object.assign(new Error("team_required"), { status: 400 });
    }
    if (flags.role === "home" && !input.ownerEmail) {
      throw Object.assign(new Error("owner_required"), { status: 400 });
    }

    const requestId = (input.requestId ?? randomUUID()).trim();
    if (!requestId) throw Object.assign(new Error("request_id_required"), { status: 400 });
    const existing = await config.store.getByRequestId(requestId);
    if (existing) return existing;

    const id = randomUUID();
    const machineId = `cm-${id.replace(/-/g, "").slice(0, 16)}`;
    const appName = `fizot-${machineId}`.toLowerCase();
    const network = `fizot-net-${machineId}`;
    const publicUrl = `https://${appName}.fly.dev`;
    const bootstrapSecret = mintBootstrapSecret();
    const createdAt = new Date(now()).toISOString();

    const stub: WorkspaceRecord = {
      id,
      plan: input.plan,
      appName,
      network,
      machineId,
      flyMachineId: "",
      flyVolumeId: "",
      publicUrl,
      role: flags.role,
      bootstrapSecret,
      createdAt,
      requestId,
      state: "requested",
      stateChangedAt: createdAt,
      stateReason: "create_requested",
      ...(input.ownerEmail ? { ownerEmail: input.ownerEmail.trim().toLowerCase() } : {}),
      ...(input.teamId ? { teamId: input.teamId } : {}),
      ...(input.teamName ? { teamName: input.teamName } : {}),
    };
    await config.store.create(stub);
    await config.store.transition(id, "creating", "provision_start", now);

    let flyAppClaimed = false;
    try {
      const priorApp = await config.fly.getApp(appName);
      if (!priorApp) {
        await config.fly.createApp({ appName, org: config.flyOrg, network });
      }
      flyAppClaimed = true;
      // Ownership marker as soon as the Fly app exists so partial failures stay attributable.
      if (input.stagingRunId?.trim()) {
        await config.fly.setSecrets({
          appName,
          secrets: { FIZOT_STAGING_RUN_ID: input.stagingRunId.trim() },
        }).catch(() => undefined);
      }
      // Machines API apps have no public IP until allocated; without this, *.fly.dev fetch fails.
      await config.fly.allocateIps(appName).catch(() => undefined);
      let volumes = await config.fly.listVolumes(appName).catch(() => []);
      let volume = volumes[0];
      if (!volume) {
        volume = await config.fly.createVolume({
          appName,
          name: "omb_home",
          region: config.flyRegion,
          sizeGb: flags.volumeGb || FLY_HOME_VOLUME_GB,
        });
      }
      const secrets = await config.fly.setSecrets({
        appName,
        secrets: {
          OMB_CLOUD_ADMIN_URL: config.adminUrl,
          OMB_CLOUD_BOOTSTRAP_SECRET: bootstrapSecret,
          ...(input.stagingRunId?.trim()
            ? { FIZOT_STAGING_RUN_ID: input.stagingRunId.trim() }
            : {}),
        },
      });
      const env: Record<string, string> = {
        OMB_CLOUD_ROLE: flags.role,
        OMB_CLOUD_MACHINE_ID: machineId,
        OMB_PUBLIC_URL: publicUrl,
        // Cold wake after stop: Caddy holds until the server listens (cloud-pro.md).
        OMB_CLOUD_EDGE_HOLD: "30s",
      };
      if (flags.role === "team" && input.teamId && input.teamName) {
        env.OMB_CLOUD_TEAM_ID = input.teamId;
        env.OMB_CLOUD_TEAM_NAME = input.teamName;
      }
      let machines = await config.fly.listMachines(appName).catch(() => []);
      let machine = machines[0];
      if (!machine) {
        machine = await config.fly.createMachine({
          appName,
          region: config.flyRegion,
          name: "home",
          image: config.machineImage,
          volumeId: volume.id,
          env,
          guest: {
            cpu_kind: "shared",
            cpus: flags.cpus,
            memory_mb: flags.memoryMb,
          },
          autoDestroy: true,
          minSecretsVersion: secrets.version || undefined,
        });
      }
      await config.store.update(id, {
        flyMachineId: machine.id,
        flyVolumeId: volume.id,
      });
      return config.store.transition(id, "ready", "provision_complete", now);
    } catch (error) {
      await config.store.transition(id, "failed", `provision_error:${error instanceof Error ? error.message : String(error)}`, now).catch(() => undefined);
      // Always attach the reserved appName once provision started so staging can track cleanup
      // even when a later Fly API call fails after createApp.
      const base = error instanceof Error ? error : new Error(String(error));
      throw Object.assign(base, {
        status: statusOfUnknown(error) || 502,
        appName,
        flyAppClaimed,
      });
    }
  }

  function statusOfUnknown(error: unknown): number | undefined {
    if (error && typeof error === "object" && "status" in error && typeof (error as { status: unknown }).status === "number") {
      return (error as { status: number }).status;
    }
    return undefined;
  }

  async function signedMachineGet(workspace: WorkspaceRecord, pathAndQuery: string): Promise<Response> {
    const headers = await signAdminRequest({
      secret: workspace.bootstrapSecret,
      method: "GET",
      target: pathAndQuery,
      body: "",
      nonces,
      now,
    });
    try {
      return await machineFetch(`${workspace.publicUrl}${pathAndQuery}`, { method: "GET", headers });
    } catch (error) {
      throw Object.assign(new Error(describeFetchError(error)), { status: 502, cause: error });
    }
  }

  async function signedMachinePost(workspace: WorkspaceRecord, path: string, bodyObj: unknown): Promise<Response> {
    const body = Buffer.from(JSON.stringify(bodyObj));
    const headers = await signAdminRequest({
      secret: workspace.bootstrapSecret,
      method: "POST",
      target: path,
      body,
      nonces,
      now,
    });
    try {
      return await machineFetch(`${workspace.publicUrl}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
      });
    } catch (error) {
      throw Object.assign(new Error(describeFetchError(error)), { status: 502, cause: error });
    }
  }

  async function workspaceHealth(id: string) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    const response = await signedMachineGet(workspace, "/api/cloud/health?after=0");
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body, workspaceId: workspace.id };
  }

  async function workspacePower(id: string, idleMinutes?: number) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    const q = idleMinutes !== undefined ? `?idleMinutes=${idleMinutes}` : "";
    const response = await signedMachineGet(workspace, `/api/cloud/power${q}`);
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body, workspaceId: workspace.id };
  }

  /**
   * Sleep handshake then Fly Machines stop.
   * HTTP 409 from /api/cloud/power/sleep means the home is not idle yet
   * (e.g. busy:["just-woke"] for 2 minutes after boot) — callers must wait
   * and retry; this helper polls until idle or deadline.
   */
  async function workspaceSleep(id: string, input: {
    idleMinutes?: number;
    waitMs?: number;
  } = {}) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    // Team Clouds never sleep (docs/team-cloud.md busy:["team"]).
    if (workspace.role === "team" || planFlags(workspace.plan)?.sleepAllowed === false) {
      return {
        status: 409,
        body: { ok: false, busy: ["team"], error: "sleep_refused_team" },
        workspaceId: workspace.id,
      };
    }
    const idleMinutes = input.idleMinutes ?? 1;
    const deadline = Date.now() + (input.waitMs ?? 5 * 60_000);
    let lastBusy: unknown = null;
    while (Date.now() < deadline) {
      const power = await workspacePower(id, idleMinutes);
      const body = power.body as { idle?: boolean; busy?: unknown; wokeAt?: number };
      if (power.status === 200 && body.idle === true) break;
      lastBusy = body.busy ?? body;
      const wokeAt = typeof body.wokeAt === "number" ? body.wokeAt : 0;
      const justWokeLeft = Math.max(0, wokeAt + 120_000 - Date.now());
      await new Promise((r) => setTimeout(r, Math.min(15_000, Math.max(2_000, justWokeLeft || 5_000))));
    }
    const sleepRes = await signedMachinePost(workspace, "/api/cloud/power/sleep", {
      v: 1,
      idleMinutes,
    });
    const sleepBody = await sleepRes.json().catch(() => ({})) as { ok?: boolean; busy?: unknown; nextDueAt?: number | null };
    if (sleepRes.status !== 200) {
      throw Object.assign(
        new Error(`power_sleep_refused:${sleepRes.status}:${JSON.stringify(sleepBody.busy ?? sleepBody)}`),
        { status: sleepRes.status === 409 ? 409 : 502, body: sleepBody, lastBusy },
      );
    }
    if (!workspace.flyMachineId) {
      throw Object.assign(new Error("missing_fly_machine_id"), { status: 500 });
    }
    // Staging machines use auto_destroy: a Fly stop exits the guest and destroys
    // the machine. Suspend keeps the Machine (rootfs billed) so the asleep probe
    // can sample a non-started state, then wake via start.
    await config.fly.suspendMachine(workspace.appName, workspace.flyMachineId);
    await config.fly.waitMachine(workspace.appName, workspace.flyMachineId, "suspended", { timeoutSec: 120 });
    const machine = await config.fly.getMachine(workspace.appName, workspace.flyMachineId);
    if (machine.state !== "suspended" && machine.state !== "stopped") {
      throw Object.assign(new Error(`machine_not_asleep:${machine.state}`), { status: 502 });
    }
    return {
      status: 200,
      body: { ok: true, sleep: sleepBody, machineState: machine.state, machineId: machine.id },
      workspaceId: workspace.id,
    };
  }

  async function workspaceWake(id: string, input: { healthWaitMs?: number } = {}) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    if (!workspace.flyMachineId) {
      throw Object.assign(new Error("missing_fly_machine_id"), { status: 500 });
    }
    let started = false;
    for (let attempt = 1; attempt <= 3 && !started; attempt++) {
      try {
        await config.fly.startMachine(workspace.appName, workspace.flyMachineId);
        await config.fly.waitMachine(workspace.appName, workspace.flyMachineId, "started", { timeoutSec: 120 });
        started = true;
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
    const healthDeadline = Date.now() + (input.healthWaitMs ?? 3 * 60_000);
    let lastHealth: { status: number; body: unknown } | null = null;
    while (Date.now() < healthDeadline) {
      try {
        const health = await workspaceHealth(id);
        lastHealth = { status: health.status, body: health.body };
        const body = health.body as { ok?: boolean; v?: number };
        if (health.status === 200 && (body.ok === true || body.v === 1)) {
          const machine = await config.fly.getMachine(workspace.appName, workspace.flyMachineId);
          return {
            status: 200,
            body: { ok: true, health: health.body, machineState: machine.state },
            workspaceId: workspace.id,
          };
        }
      } catch {
        // Cold wake: edge may 502 until the process listens.
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    throw Object.assign(
      new Error(`wake_health_timeout:${JSON.stringify(lastHealth)}`),
      { status: 504 },
    );
  }

  async function workspacePairing(id: string, input: {
    label?: string;
    ttlSeconds?: number;
    /** Membership claim — role must come from Admin membership, never a client-supplied elevation. */
    member?: { email: string; role: TeamRole };
  }) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    const body: Record<string, unknown> = {
      label: input.label ?? (workspace.role === "team" ? "Fizot app (Team Cloud)" : "Fizot app (Cloud)"),
      ttlSeconds: input.ttlSeconds ?? 300,
    };
    if (workspace.role === "team") {
      if (!input.member) throw Object.assign(new Error("member_required"), { status: 400 });
      body.member = { email: input.member.email, role: input.member.role };
      if (workspace.teamId && workspace.teamName) {
        body.team = { id: workspace.teamId, name: workspace.teamName };
      } else if (workspace.teamId) {
        body.team = { id: workspace.teamId };
      }
    }
    const response = await signedMachinePost(workspace, "/api/cloud/pairing", body);
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    const credential = typeof payload.credential === "string" ? payload.credential : `omb_pair_${randomBytes(12).toString("base64url")}`;
    const pairingLink = `${workspace.publicUrl}/pair#signin=${credential}`;
    return {
      status: response.status,
      body: {
        ...payload,
        pairingLink,
        ...(workspace.role === "team" && input.member ? { scopes: teamRoleScopes(input.member.role) } : {}),
      },
      workspaceId: workspace.id,
    };
  }

  /** Tell the Team machine a member left — private chats deleted, never handed to an admin. */
  async function workspaceMemberLeft(id: string, email: string) {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    if (workspace.role !== "team") {
      throw Object.assign(new Error("not_a_team"), { status: 400 });
    }
    const response = await signedMachinePost(workspace, CLOUD_TEAM_MEMBER_LEFT_PATH, {
      email: email.trim().toLowerCase(),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body, workspaceId: workspace.id };
  }

  /**
   * Marks deleting + enqueues the deletion job. Returns immediately with the
   * receipt; callers (tests / erase mode) may await runDeletionJob.
   */
  async function destroyWorkspace(id: string): Promise<{
    destroyed: false;
    deleting: true;
    appName: string;
    receipt: Awaited<ReturnType<typeof requestDeletion>>;
  }> {
    const workspace = await config.store.get(id);
    if (!workspace) throw Object.assign(new Error("not_found"), { status: 404 });
    const receipt = await deletionRunner.requestDeletion(id, "owner_delete");
    // Kick the job; do not block the HTTP response on full completion.
    void deletionRunner.runOnce(id).catch((error) => {
      console.error(`deletion_job_error:${id}:${error instanceof Error ? error.message : String(error)}`);
    });
    return { destroyed: false, deleting: true, appName: workspace.appName, receipt };
  }

  async function runDeletionJob(id: string) {
    return deletionRunner.runOnce(id);
  }

  async function getDeletionReceipt(id: string) {
    return config.store.getDeletionReceipt(id);
  }

  return {
    createWorkspace,
    workspaceHealth,
    workspacePower,
    workspaceSleep,
    workspaceWake,
    workspacePairing,
    workspaceMemberLeft,
    destroyWorkspace,
    runDeletionJob,
    getDeletionReceipt,
    deletionRunner,
    store: config.store,
    fly: config.fly,
  };
}

export type AdminServices = ReturnType<typeof createAdminServices>;
