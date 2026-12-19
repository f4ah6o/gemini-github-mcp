import { describe, expect, it } from "vitest";
import { callMcpTool, jsonResponse } from "./test-helpers.js";

describe("Phase 5 tools: Search, security alerts, protection, webhooks, Pages, collaborators", () => {
  it("supports search, branch protection, rulesets, webhooks, alerts, Pages, collaborators", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";

      if (method === "GET" && url.pathname === "/search/code") {
        expect(url.searchParams.get("q")).toContain("repo:f4ah6o/demo");
        return jsonResponse({
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              name: "guard.ts",
              path: "src/guard.ts",
              sha: "sha1",
              html_url: "https://github.com/f4ah6o/demo/blob/main/src/guard.ts",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/search/issues") {
        expect(url.searchParams.get("q")).toContain("repo:f4ah6o/demo");
        return jsonResponse({
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              number: 10,
              title: "Phase 5",
              state: "open",
              html_url: "https://github.com/f4ah6o/demo/pull/10",
              pull_request: {},
              user: { login: "f4ah6o" },
              labels: [{ name: "enhancement" }],
              updated_at: "2026-12-19T00:00:00Z",
            },
          ],
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/branches/main/protection") {
        return jsonResponse({
          enforce_admins: { enabled: true },
          allow_force_pushes: { enabled: false },
          allow_deletions: { enabled: false },
          required_status_checks: { strict: true, contexts: ["verify"] },
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/rulesets") {
        return jsonResponse([
          { id: 1, name: "protect-main", target: "branch", enforcement: "active" },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/hooks") {
        return jsonResponse([
          {
            id: 55,
            name: "web",
            active: true,
            events: ["push"],
            config: { url: "https://example.com/hook", content_type: "json" },
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      if (method === "POST" && url.pathname === "/repos/f4ah6o/demo/hooks") {
        return jsonResponse(
          {
            id: 56,
            name: "web",
            active: true,
            events: ["push", "pull_request"],
            config: { url: "https://example.com/new", content_type: "json" },
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
          201,
        );
      }
      if (method === "DELETE" && url.pathname === "/repos/f4ah6o/demo/hooks/56") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/dependabot/alerts") {
        return jsonResponse([
          {
            number: 1,
            state: "open",
            dependency: { package: { ecosystem: "npm", name: "vite" } },
            security_advisory: { ghsa_id: "GHSA-1234", severity: "high", summary: "Issue" },
            html_url: "https://github.com/f4ah6o/demo/security/dependabot/1",
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/code-scanning/alerts") {
        return jsonResponse([
          {
            number: 2,
            state: "open",
            rule: { id: "js/xss", security_severity_level: "high", description: "XSS" },
            tool: { name: "CodeQL" },
            most_recent_instance: { location: { path: "src/app.ts", start_line: 12 } },
            html_url: "https://github.com/f4ah6o/demo/security/code-scanning/2",
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/secret-scanning/alerts") {
        return jsonResponse([
          {
            number: 3,
            state: "open",
            secret_type: "github_personal_access_token",
            secret_type_display_name: "GitHub PAT",
            resolution: null,
            html_url: "https://github.com/f4ah6o/demo/security/secret-scanning/3",
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/pages") {
        return jsonResponse({
          status: "built",
          html_url: "https://f4ah6o.github.io/demo/",
          build_type: "workflow",
          https_enforced: true,
        });
      }
      if (method === "GET" && url.pathname === "/repos/f4ah6o/demo/collaborators") {
        return jsonResponse([
          {
            login: "f4ah6o",
            id: 1,
            role_name: "admin",
            permissions: { admin: true, push: true, pull: true },
            html_url: "https://github.com/f4ah6o",
          },
        ]);
      }
      throw new Error(`Unexpected: ${method} ${url.pathname}`);
    };

    const code = await callMcpTool(mockFetch, "github_search_code", {
      repo: "f4ah6o/demo",
      query: "assertAllowedRepo",
    });
    expect(code.data).toMatchObject({ total_count: 1 });

    const issues = await callMcpTool(mockFetch, "github_search_issues", {
      repo: "f4ah6o/demo",
      query: "Phase 5",
    });
    expect(issues.data).toMatchObject({ total_count: 1 });

    const protection = await callMcpTool(mockFetch, "github_get_branch_protection", {
      repo: "f4ah6o/demo",
      branch: "main",
    });
    expect(protection.data).toMatchObject({ enforce_admins: true });

    const rulesets = await callMcpTool(mockFetch, "github_list_rulesets", {
      repo: "f4ah6o/demo",
    });
    expect(rulesets.data).toMatchObject({ count: 1 });

    const hooks = await callMcpTool(mockFetch, "github_list_webhooks", {
      repo: "f4ah6o/demo",
    });
    expect(hooks.data).toMatchObject({ count: 1 });

    const badHook = await callMcpTool(mockFetch, "github_create_webhook", {
      repo: "f4ah6o/demo",
      url: "http://insecure.example.com/hook",
    });
    expect(badHook.isError).toBe(true);

    const createdHook = await callMcpTool(mockFetch, "github_create_webhook", {
      repo: "f4ah6o/demo",
      url: "https://example.com/new",
      events: ["push", "pull_request"],
    });
    expect(createdHook.data).toMatchObject({ id: 56 });

    const deletedHook = await callMcpTool(mockFetch, "github_delete_webhook", {
      repo: "f4ah6o/demo",
      hook_id: 56,
    });
    expect(deletedHook.data).toMatchObject({ deleted: true });

    const depAlerts = await callMcpTool(mockFetch, "github_list_dependabot_alerts", {
      repo: "f4ah6o/demo",
    });
    expect(depAlerts.data).toMatchObject({ count: 1 });

    const codeAlerts = await callMcpTool(mockFetch, "github_list_code_scanning_alerts", {
      repo: "f4ah6o/demo",
    });
    expect(codeAlerts.data).toMatchObject({ count: 1 });

    const secretAlerts = await callMcpTool(mockFetch, "github_list_secret_scanning_alerts", {
      repo: "f4ah6o/demo",
    });
    expect(secretAlerts.data).toMatchObject({ count: 1 });

    const pages = await callMcpTool(mockFetch, "github_get_pages", {
      repo: "f4ah6o/demo",
    });
    expect(pages.data).toMatchObject({ status: "built" });

    const collaborators = await callMcpTool(mockFetch, "github_list_collaborators", {
      repo: "f4ah6o/demo",
    });
    expect(collaborators.data).toMatchObject({ count: 1 });
  });
});
