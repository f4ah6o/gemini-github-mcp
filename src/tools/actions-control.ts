import { z } from "zod";
import { GitHubApiError } from "../github.js";
import { assertAllowedRepo, assertSafeBranchName } from "../guard.js";
import { type ToolContext, errResult, okJson, resolveReadTarget } from "./helpers.js";

interface WorkflowsListApi {
  total_count: number;
  workflows: Array<{
    id: number;
    name: string;
    path: string;
    state: string;
    html_url: string;
    updated_at: string;
  }>;
}

interface ActionsVariablesListApi {
  total_count: number;
  variables: Array<{
    name: string;
    value: string;
    created_at: string;
    updated_at: string;
  }>;
}

interface ActionsSecretsListApi {
  total_count: number;
  secrets: Array<{
    name: string;
    created_at: string;
    updated_at: string;
  }>;
}

interface EnvironmentsListApi {
  total_count: number;
  environments?: Array<{
    id: number;
    name: string;
    html_url?: string;
    created_at?: string;
    updated_at?: string;
  }>;
}

interface DeploymentApi {
  id: number;
  sha: string;
  ref: string;
  environment: string;
  description: string | null;
  creator?: { login?: string } | null;
  created_at: string;
  updated_at: string;
}

export function registerActionsControlTools({
  server,
  github,
  publicGithub,
  guardConfig,
}: ToolContext): void {
  const readCtx = { github, publicGithub, guardConfig };

  server.tool(
    "github_list_workflows",
    "List GitHub Actions workflow definitions in a repository (public repos allowed for read-only access).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum workflows to return (default: 50)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name, client } = resolveReadTarget(repo, readCtx);
        const perPage = Math.min(Math.max(limit ?? 50, 1), 100);
        const data = await client.apiRequest<WorkflowsListApi>(
          `/repos/${owner}/${name}/actions/workflows?per_page=${perPage}`,
        );
        return okJson({
          total_count: data.total_count,
          workflows: data.workflows.map((w) => ({
            id: w.id,
            name: w.name,
            path: w.path,
            state: w.state,
            url: w.html_url,
            updated_at: w.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_dispatch_workflow",
    "Trigger a GitHub Actions workflow_dispatch event on a workflow file or ID.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      workflow_id: z
        .union([z.string().min(1), z.number().int().min(1)])
        .describe('Workflow filename (e.g. "deploy.yml") or numeric workflow ID'),
      ref: z.string().min(1).describe("Branch or tag name to run the workflow on"),
      inputs: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional workflow_dispatch key-value string inputs"),
    },
    async ({ repo, workflow_id, ref, inputs }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const safeRef = assertSafeBranchName(ref);
        const wfId = encodeURIComponent(String(workflow_id).trim());
        await github.apiRequest<void>(
          `/repos/${owner}/${name}/actions/workflows/${wfId}/dispatches`,
          {
            method: "POST",
            body: JSON.stringify({
              ref: safeRef,
              ...(inputs ? { inputs } : {}),
            }),
          },
        );
        return okJson({
          repo: `${owner}/${name}`,
          workflow_id,
          ref: safeRef,
          dispatched: true,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_rerun_workflow",
    "Re-run a GitHub Actions workflow run (all jobs or only failed jobs).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      run_id: z.number().int().min(1).describe("Workflow run ID"),
      failed_only: z
        .boolean()
        .optional()
        .describe("Set true to re-run only failed jobs (default: false)"),
    },
    async ({ repo, run_id, failed_only }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const suffix = failed_only ? "rerun-failed-jobs" : "rerun";
        await github.apiRequest<void>(`/repos/${owner}/${name}/actions/runs/${run_id}/${suffix}`, {
          method: "POST",
        });
        return okJson({
          repo: `${owner}/${name}`,
          run_id,
          failed_only: Boolean(failed_only),
          rerun_requested: true,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_cancel_workflow_run",
    "Cancel an in-progress or queued GitHub Actions workflow run.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      run_id: z.number().int().min(1).describe("Workflow run ID to cancel"),
    },
    async ({ repo, run_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(`/repos/${owner}/${name}/actions/runs/${run_id}/cancel`, {
          method: "POST",
        });
        return okJson({ repo: `${owner}/${name}`, run_id, cancel_requested: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_artifact",
    "Delete a GitHub Actions artifact by ID in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      artifact_id: z.number().int().min(1).describe("Artifact ID to delete"),
    },
    async ({ repo, artifact_id }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        await github.apiRequest<void>(`/repos/${owner}/${name}/actions/artifacts/${artifact_id}`, {
          method: "DELETE",
        });
        return okJson({ repo: `${owner}/${name}`, artifact_id, deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_actions_variables",
    "List GitHub Actions repository variables in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum variables to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const data = await github.apiRequest<ActionsVariablesListApi>(
          `/repos/${owner}/${name}/actions/variables?per_page=${perPage}`,
        );
        return okJson({
          total_count: data.total_count,
          variables: data.variables,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_upsert_actions_variable",
    "Create or update a GitHub Actions repository variable in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      name: z.string().min(1).describe("Variable name (e.g. ALLOWED_REPOS)"),
      value: z.string().describe("Variable value"),
    },
    async ({ repo, name: varName, value }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const trimmedName = varName.trim();
        let action: "updated" | "created" = "updated";
        try {
          await github.apiRequest<void>(
            `/repos/${owner}/${name}/actions/variables/${encodeURIComponent(trimmedName)}`,
            {
              method: "PATCH",
              body: JSON.stringify({ name: trimmedName, value }),
            },
          );
        } catch (err) {
          if (err instanceof GitHubApiError && err.status === 404) {
            await github.apiRequest<void>(`/repos/${owner}/${name}/actions/variables`, {
              method: "POST",
              body: JSON.stringify({ name: trimmedName, value }),
            });
            action = "created";
          } else {
            throw err;
          }
        }
        return okJson({ repo: `${owner}/${name}`, name: trimmedName, action });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_delete_actions_variable",
    "Delete a GitHub Actions repository variable by name.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      name: z.string().min(1).describe("Variable name to delete"),
    },
    async ({ repo, name: varName }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const trimmedName = varName.trim();
        await github.apiRequest<void>(
          `/repos/${owner}/${name}/actions/variables/${encodeURIComponent(trimmedName)}`,
          { method: "DELETE" },
        );
        return okJson({ repo: `${owner}/${name}`, name: trimmedName, deleted: true });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_actions_secrets",
    "List GitHub Actions secret names and metadata (values are never exposed by GitHub).",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum secrets to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const data = await github.apiRequest<ActionsSecretsListApi>(
          `/repos/${owner}/${name}/actions/secrets?per_page=${perPage}`,
        );
        return okJson({
          total_count: data.total_count,
          secrets: data.secrets,
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_environments",
    "List deployment environments configured in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum environments to return (default: 30)"),
    },
    async ({ repo, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 30, 1), 100);
        const data = await github.apiRequest<EnvironmentsListApi>(
          `/repos/${owner}/${name}/environments?per_page=${perPage}`,
        );
        return okJson({
          total_count: data.total_count,
          environments: (data.environments ?? []).map((e) => ({
            id: e.id,
            name: e.name,
            url: e.html_url ?? null,
            created_at: e.created_at ?? null,
            updated_at: e.updated_at ?? null,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );

  server.tool(
    "github_list_deployments",
    "List recent deployments in an allowed repository.",
    {
      repo: z.string().describe('Repository in "owner/repo" format'),
      environment: z.string().min(1).optional().describe("Optional environment name filter"),
      ref: z.string().min(1).optional().describe("Optional branch, tag, or SHA filter"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Maximum deployments to return (default: 20)"),
    },
    async ({ repo, environment, ref, limit }) => {
      try {
        const { owner, name } = assertAllowedRepo(repo, guardConfig);
        const perPage = Math.min(Math.max(limit ?? 20, 1), 100);
        const query = new URLSearchParams({ per_page: String(perPage) });
        if (environment?.trim()) query.set("environment", environment.trim());
        if (ref?.trim()) query.set("ref", assertSafeBranchName(ref));

        const items = await github.apiRequest<DeploymentApi[]>(
          `/repos/${owner}/${name}/deployments?${query.toString()}`,
        );
        return okJson({
          count: items.length,
          deployments: items.map((d) => ({
            id: d.id,
            sha: d.sha,
            ref: d.ref,
            environment: d.environment,
            description: d.description,
            creator: d.creator?.login ?? null,
            created_at: d.created_at,
            updated_at: d.updated_at,
          })),
        });
      } catch (error) {
        return errResult(error);
      }
    },
  );
}
