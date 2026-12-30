/**
 * A local stand-in for a customer's Supabase project: Postgres with Supabase's
 * API roles, and the PostgREST that Supabase runs, behind /rest/v1.
 *
 * `autoGrants` is the one setting that differs between projects. Supabase used
 * to grant the API roles access to every new table in `public`; projects
 * created since 2026-05-30 do not (GIT-133). The other Pro e2e tests point the
 * server at a postgres:// URL, so no request of theirs reaches a store, and the
 * cloud venue is an older project that still grants. Neither can see a missing
 * GRANT.
 */

import { createHmac } from "crypto";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { Client } from "pg";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from "testcontainers";

/** The same image in two registries: each refuses CI's shared addresses now and then ("Data limit exceeded"). */
const POSTGREST_IMAGES = ["postgrest/postgrest:v14.3", "public.ecr.aws/supabase/postgrest:v14.3"];
const JWT_SECRET = "local-test-secret-that-is-at-least-32-characters";
const EMBEDDING_DIM = 1536;

export interface StoreRequest {
  method: string;
  path: string;
  status: number;
  bytes: number;
}

export interface LocalSupabase {
  url: string;
  serviceKey: string;
  anonKey: string;
  embeddingsUrl: string;
  pg: Client;
  /** Every request the store answered, oldest first. */
  requests: StoreRequest[];
  /** Run SQL as the SQL editor does, then let PostgREST see the result. */
  applySql(sql: string): Promise<void>;
  stop(): Promise<void>;
}

function apiKey(role: "anon" | "service_role"): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({ role, iss: "supabase", exp: 4102444800 })}`;
  return `${body}.${createHmac("sha256", JWT_SECRET).update(body).digest("base64url")}`;
}

/** Deterministic bag-of-words vectors in Ollama's /api/embed shape. */
function embed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIM).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? ["empty"]) {
    const hash = createHmac("sha256", "embed").update(word).digest();
    for (let i = 0; i < 6; i += 2) vector[hash.readUInt16BE(i) % EMBEDDING_DIM] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((x) => x / norm);
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function startLocalSupabase(options: { autoGrants: boolean }): Promise<LocalSupabase> {
  const network: StartedNetwork = await new Network().start();
  const db: StartedPostgreSqlContainer = await new PostgreSqlContainer("pgvector/pgvector:pg16")
    .withDatabase("postgres")
    .withUsername("postgres")
    .withPassword("postgres")
    .withNetwork(network)
    .withNetworkAliases("db")
    .start();

  const pg = new Client({ connectionString: db.getConnectionUri() });
  await pg.connect();
  await pg.query(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'authenticator';
    GRANT anon, authenticated, service_role TO authenticator;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    CREATE SCHEMA auth;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    CREATE FUNCTION auth.role() RETURNS TEXT LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role'
    $$;
  `);
  if (options.autoGrants) {
    await pg.query(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    `);
  }

  const startPostgrest = (image: string): Promise<StartedTestContainer> => new GenericContainer(image)
    .withNetwork(network)
    .withEnvironment({
      PGRST_DB_URI: "postgres://authenticator:authenticator@db:5432/postgres",
      PGRST_DB_SCHEMAS: "public",
      PGRST_DB_ANON_ROLE: "anon",
      PGRST_JWT_SECRET: JWT_SECRET,
    })
    .withExposedPorts(3000)
    .withWaitStrategy(Wait.forHttp("/", 3000))
    .start();
  const postgrest = await startPostgrest(POSTGREST_IMAGES[0]).catch((error) => {
    console.error(`[e2e] ${POSTGREST_IMAGES[0]} did not start, trying ${POSTGREST_IMAGES[1]}: ${error}`);
    return startPostgrest(POSTGREST_IMAGES[1]);
  });
  const upstream = `http://${postgrest.getHost()}:${postgrest.getMappedPort(3000)}`;

  const requests: StoreRequest[] = [];
  const gateway = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = (req.url ?? "/").replace(/^\/rest\/v1/, "") || "/";
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length", "accept-encoding", "transfer-encoding"].includes(k)),
      ) as Record<string, string>;
      try {
        const answer = await fetch(upstream + path, {
          method: req.method,
          headers,
          body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
        });
        const body = Buffer.from(await answer.arrayBuffer());
        requests.push({ method: req.method ?? "", path, status: answer.status, bytes: body.length });
        res.statusCode = answer.status;
        for (const name of ["content-type", "content-range", "location"]) {
          const value = answer.headers.get(name);
          if (value) res.setHeader(name, value);
        }
        res.end(body);
      } catch (error) {
        res.statusCode = 502;
        res.end(String(error));
      }
    });
  });
  const url = await listen(gateway);

  const embeddings = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { input } = JSON.parse(body || "{}");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "fake", embeddings: [input].flat().map((t) => embed(String(t))) }));
    });
  });
  const embeddingsUrl = await listen(embeddings);

  return {
    url,
    serviceKey: apiKey("service_role"),
    anonKey: apiKey("anon"),
    embeddingsUrl,
    pg,
    requests,
    async applySql(sql) {
      await pg.query(sql);
      await pg.query("NOTIFY pgrst, 'reload schema'");
      // Wait until PostgREST knows the tables: 404 is "not in the schema cache".
      for (let i = 0; i < 100; i++) {
        const probe = await fetch(`${upstream}/gitmem_threads?select=id&limit=0`, {
          headers: { Authorization: `Bearer ${apiKey("service_role")}` },
        });
        if (probe.status !== 404) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("PostgREST never picked up the new schema");
    },
    async stop() {
      gateway.closeAllConnections();
      embeddings.closeAllConnections();
      gateway.close();
      embeddings.close();
      await pg.end().catch(() => {});
      await postgrest.stop().catch(() => {});
      await db.stop().catch(() => {});
      await network.stop().catch(() => {});
    },
  };
}
