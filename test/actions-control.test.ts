import { describe, expect, it } from "vitest";
import { callMcpTool, jsonResponse } from "./test-helpers.js";

describe("Phase 4 tools: Actions control, variables, secrets, environments, deployments", () => {
  it("supports workflow listing, dispatch, rerun, cancel, artifact delete, variables, secrets, envs, deployments", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/workflows") {
        return jsonResponse({
          total_count: 1,
          workflows: [
            {
              id: 11,
              name: "CI",
              path: ".github/workflows/ci.yml",
              state: "active",
              html_url: "https://github.com/f4ah6o/demo/blob/main/.github/workflows/ci.yml",
              updated_at: "2026-12-19T00:00:00Z",
            },
          ],
        });
      }
      if (
        method === "POST" &&
        url.pathname === "/repos/f4ah6o/demo/actions/workflows/deploy.yml/dispatches"
      ) {
        return new Response(null, { status: 204 });
      }
      if (
        method === "POST" &&
        url.pathname === "/repos/f4ah6o/demo/actions/runs/500/rerun-failed-jobs"
      ) {
        return new Response(null, { status: 201 });
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/actions/runs/500/cancel") {
        return new Response(null, { status: 202 });
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/actions/artifacts/700") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/variables") {
        return jsonResponse({
          total_count: 1,
          variables: [
            {
              name: "ALLOWED_REPOS",
              value: "f4ah6o/*",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-19T00:00:00Z",
            },
          ],
        });
      }
      if (method === "PATCH" && url.pathname === "/repos/f4ah6o/demo/actions/variables/NEW_VAR") {
        return jsonResponse({ message: "Not Found" }, 404);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/actions/variables") {
        return new Response(null, { status: 201 });
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/actions/variables/NEW_VAR") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/actions/secrets") {
        return jsonResponse({
          total_count: 1,
          secrets: [
            {
              name: "CLOUDFLARE_API_TOKEN",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-19T00:00:00Z",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/environments") {
        return jsonResponse({
          total_count: 1,
          environments: [{ id: 1, name: "production" }],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/deployments") {
        return jsonResponse([
          {
            id: 90,
            sha: "abc123",
            ref: "main",
            environment: "production",
            description: "Deploy",
            creator: { login: "f4ah6o" },
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const workflows = await callMcpTool(mockFetch, "github_list_workflows", {
      repo: "f4ah6o/demo",
    });
    expect(workflows.data).toMatchObject({ total_count: 1 });

    const dispatched = await callMcpTool(mockFetch, "github_dispatch_workflow", {
      repo: "f4ah6o/demo",
      workflow_id: "deploy.yml",
      ref: "main",
      inputs: { env: "prod" },
    });
    expect(dispatched.data).toMatchObject({ dispatched: true });

    const rerun = await callMcpTool(mockFetch, "github_rerun_workflow", {
      repo: "f4ah6o/demo",
      run_id: 500,
      failed_only: true,
    });
    expect(rerun.data).toMatchObject({ rerun_requested: true, failed_only: true });

    const canceled = await callMcpTool(mockFetch, "github_cancel_workflow_run", {
      repo: "f4ah6o/demo",
      run_id: 500,
    });
    expect(canceled.data).toMatchObject({ cancel_requested: true });

    const deletedArt = await callMcpTool(mockFetch, "github_delete_artifact", {
      repo: "f4ah6o/demo",
      artifact_id: 700,
    });
    expect(deletedArt.data).toMatchObject({ deleted: true });

    const vars = await callMcpTool(mockFetch, "github_list_actions_variables", {
      repo: "f4ah6o/demo",
    });
    expect(vars.data).toMatchObject({ total_count: 1 });

    const createdVar = await callMcpTool(mockFetch, "github_upsert_actions_variable", {
      repo: "f4ah6o/demo",
      name: "NEW_VAR",
      value: "123",
    });
    expect(createdVar.data).toMatchObject({ name: "NEW_VAR", action: "created" });

    const deletedVar = await callMcpTool(mockFetch, "github_delete_actions_variable", {
      repo: "f4ah6o/demo",
      name: "NEW_VAR",
    });
    expect(deletedVar.data).toMatchObject({ deleted: true });

    const secrets = await callMcpTool(mockFetch, "github_list_actions_secrets", {
      repo: "f4ah6o/demo",
    });
    expect(secrets.data).toMatchObject({ total_count: 1 });

    const envs = await callMcpTool(mockFetch, "github_list_environments", {
      repo: "f4ah6o/demo",
    });
    expect(envs.data).toMatchObject({ total_count: 1 });

    const deps = await callMcpTool(mockFetch, "github_list_deployments", {
      repo: "f4ah6o/demo",
      environment: "production",
    });
    expect(deps.data).toMatchObject({ count: 1 });
  });
});
