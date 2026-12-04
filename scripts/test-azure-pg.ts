/**
 * Exercises the Azure PostgreSQL backend (src/lib/server/pg-client.ts) through the
 * real SupabaseStore against a throwaway Postgres set up by db/azure/migrate.sh,
 * connected as a non-superuser like the App Service managed identity.
 * Runs in CI only (see the azure-pg job in .github/workflows/ci.yml).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import seed from "../fixtures/publication/seed-release.json";
import lore from "../fixtures/publication/lore-release.json";
import { SupabaseStore } from "../src/lib/data/supabase-store";
import { DomainError } from "../src/lib/domain/errors";
import { PublicationService } from "../src/lib/domain/publication";
import { PgClient } from "../src/lib/server/pg-client";

const PROJECT = seed.projectId;
const store = (db: PgClient) => new SupabaseStore(db as unknown as SupabaseClient, PROJECT);
const rejects = async (p: Promise<unknown>) => {
  await assert.rejects(p, (e: unknown) => e instanceof DomainError && (e.code === "FORBIDDEN" || e.code === "INTERNAL"));
};

async function main() {
  if (!process.env.TIDE_PG_TEST_PASSWORD) throw new Error("Only run inside the CI database test.");
  const service = new PgClient("service", null);
  const anon = new PgClient("anon", null);

  // Machine publisher (service role) publishes the seed release.
  const machine = { kind: "machine" as const, id: "machine-publisher", label: "Machine publisher" };
  assert.equal((await new PublicationService(store(service), PROJECT).publish(seed, machine)).status, "applied");

  // Public visitors read the published state (the seed project has public_read on) but cannot write.
  const pub = await store(anon).getActiveState();
  assert.equal(pub.version, 1);
  const records = Object.values(pub.records);
  assert.ok(records.length > 0);
  const session = records.find((r) => r.type === "session");
  const subject = session ?? records[0]!;
  assert.ok(session, "seed has a session record");

  // The GM: a Microsoft account whose object id is the user id.
  const gm = { id: randomUUID(), email: "gm@example.test" };
  await service.run((c) => c.query("insert into auth.users (id, email) values ($1, $2)", [gm.id, gm.email]));
  await service.run((c) => c.query("insert into public.project_members (project_id, user_id, role) values ($1, $2, 'gm')", [PROJECT, gm.id]));
  const g = store(new PgClient("authenticated", gm));

  // Sessions: insert, compare-and-set update, stale write.
  const s0 = { sessionId: session.id, projectId: PROJECT, status: "scheduled" as const, scheduledFor: "2026-12-24", actualRunDate: null, revision: 1, demo: false, updatedAt: null };
  const ins = await g.saveSessionState(s0, 0);
  assert.equal(ins.status, "ok");
  if (ins.status === "ok") assert.equal(ins.value.scheduledFor, "2026-12-24");
  assert.equal((await g.saveSessionState({ ...s0, status: "completed", revision: 2 }, 1)).status, "ok");
  assert.equal((await g.saveSessionState({ ...s0, revision: 2 }, 1)).status, "conflict");

  // Checklist items.
  const now = new Date().toISOString();
  const item = await g.insertChecklistItem({ id: randomUUID(), projectId: PROJECT, subjectId: session.id, label: "Bring dice", done: false, sortOrder: 1, revision: 1, demo: false, createdAt: now, updatedAt: now });
  assert.match(item.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal((await g.saveChecklistItem({ ...item, done: true, revision: 2 }, 1)).status, "ok");
  assert.equal((await g.listChecklistItems(session.id)).length, 1);
  assert.equal((await g.deleteChecklistItem(item.id, 2)).status, "ok");
  assert.equal((await g.listChecklistItems()).length, 0);

  // GM notes (author_id defaults to auth.uid()).
  await g.insertGmNote({ id: randomUUID(), projectId: PROJECT, subjectId: subject.id, body: "Secret door", demo: false, createdAt: now, authorLabel: gm.email });
  assert.equal((await g.listGmNotes(subject.id)).length, 1);

  // Print jobs: jsonb object, uuid[] links, then the attempt RPC.
  const job = await g.insertPrintJob({
    id: randomUUID(), projectId: PROJECT, title: "Tide marker", sourceUrl: null, fileReference: null, fileFormat: "stl", printerProfile: null, material: "PLA", scale: null,
    dimensions: { width: 20, height: 5, depth: 20, unit: "mm" } as never, estimatedMinutes: 30, actualMinutes: null, requestedQuantity: 2, completedQuantity: 0, failedQuantity: 0,
    status: "planned", priority: "normal", notes: null, linkedRecordIds: [subject.id], revision: 1, demo: false, createdAt: now, updatedAt: now,
  });
  assert.deepEqual(job.linkedRecordIds, [subject.id]);
  assert.equal((job.dimensions as unknown as { width: number }).width, 20);
  const saved = await g.savePrintJob({ ...job, status: "printing", revision: 2 }, 1);
  assert.equal(saved.status, "ok");
  const attempt = await g.recordPrintAttempt({ ...job, completedQuantity: 1, revision: 3 }, 2, { id: randomUUID(), printJobId: job.id, outcome: "succeeded", quantity: 1, note: null, recordedAt: now });
  assert.equal(attempt.status, "ok");
  assert.equal((await g.listPrintAttempts(job.id)).length, 1);

  // Builds: jsonb arrays.
  const build = await g.insertBuild({ id: randomUUID(), projectId: PROJECT, title: "Dashboard", category: "dashboard", purpose: null, status: "idea", links: [{ label: "Repo", url: "https://example.com" }], versions: [], notes: null, linkedRecordIds: [], revision: 1, demo: false, createdAt: now, updatedAt: now });
  assert.deepEqual(build.links, [{ label: "Repo", url: "https://example.com" }]);
  assert.equal((await g.saveBuild({ ...build, status: "planned", revision: 2 }, 1)).status, "ok");
  assert.equal((await g.listBuilds()).length, 1);

  // Activity.
  await g.insertActivity({ id: randomUUID(), projectId: PROJECT, at: now, kind: "test", summary: "Ran the Azure test", subjectId: null, actorLabel: gm.email, demo: false });
  assert.equal((await g.listActivity(10)).length, 1);

  // The GM publishes through the RPC as themselves (auth.uid / auth.jwt email).
  const user = { kind: "user" as const, id: gm.id, label: gm.email };
  assert.equal((await new PublicationService(g, PROJECT).publish(lore, user)).status, "applied");
  const releases = await g.listReleases();
  assert.equal(releases.length, 2);
  assert.equal(releases[0]!.publishedBy.kind, "user");
  assert.ok((await g.listPublicationEvents(10)).length >= 2);

  // Visitors and signed-in non-members can read but not write.
  const other = store(new PgClient("authenticated", { id: randomUUID(), email: "player@example.test" }));
  assert.equal((await other.getActiveState()).version, 2);
  await rejects(store(anon).insertChecklistItem({ ...item, id: randomUUID() }));
  await rejects(other.insertChecklistItem({ ...item, id: randomUUID() }));
  assert.equal((await other.listChecklistItems()).length, 0);
  assert.equal((await other.listGmNotes()).length, 0);

  console.log("azure pg backend: all checks passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
