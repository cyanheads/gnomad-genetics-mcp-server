# gnomad-genetics-mcp-server - Directory Structure

Generated on: 2026-12-27 16:08:16

```text
gnomad-genetics-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── gnomad-genetics-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── environment.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── variant-triage.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── gene-constraint.resource.ts
│   │   │       └── variant.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── gnomad-dataframe-describe.tool.ts
│   │       │   ├── gnomad-dataframe-drop.tool.ts
│   │       │   ├── gnomad-dataframe-query.tool.ts
│   │       │   ├── gnomad-get-coverage.tool.ts
│   │       │   ├── gnomad-get-gene-constraint.tool.ts
│   │       │   ├── gnomad-get-mitochondrial-variants.tool.ts
│   │       │   ├── gnomad-get-variant-cooccurrence.tool.ts
│   │       │   ├── gnomad-get-variant.tool.ts
│   │       │   ├── gnomad-list-gene-variants.tool.ts
│   │       │   ├── gnomad-list-structural-variants.tool.ts
│   │       │   └── gnomad-search-clinvar.tool.ts
│   │       ├── canvas-staging.ts
│   │       ├── count-limit.ts
│   │       ├── shared-schemas.ts
│   │       ├── table-write.ts
│   │       ├── variant-batch.ts
│   │       ├── variant-clinvar.ts
│   │       └── variant-page.ts
│   ├── services/
│   │   ├── clinvar/
│   │   │   ├── clinvar-service.ts
│   │   │   └── types.ts
│   │   ├── gnomad/
│   │   │   ├── absent-variants.ts
│   │   │   ├── gene-annotations.ts
│   │   │   ├── gnomad-service.ts
│   │   │   ├── identifier-normalization.ts
│   │   │   ├── list-clinvar.ts
│   │   │   ├── mitochondrial-unsupported.ts
│   │   │   ├── mitochondrial-variants.ts
│   │   │   ├── queries.ts
│   │   │   ├── regional-constraint.ts
│   │   │   ├── structural-variants.ts
│   │   │   ├── types.ts
│   │   │   ├── variant-list-stream.ts
│   │   │   └── variant-populations.ts
│   │   ├── canvas-accessor.ts
│   │   ├── upstream-deadline.ts
│   │   ├── upstream-error.ts
│   │   └── upstream-user-agent.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   ├── normalize-ids.test.ts
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── coverage-tracks/
│   │   │   ├── exac-55503800-55504600.response.json
│   │   │   ├── gnomad_r2_1-55503800-55504600.response.json
│   │   │   ├── gnomad_r3-55043800-55044600.response.json
│   │   │   ├── gnomad_r4-55043800-55044600.response.json
│   │   │   └── gnomad_r4-55043850-55044550.response.json
│   │   ├── clinvar-esummary-heavy.live.json
│   │   ├── clinvar-esummary-indel.live.json
│   │   ├── clinvar-esummary-placeholder.live.json
│   │   ├── clinvar-esummary-somatic.live.json
│   │   ├── clinvar-esummary.live.json
│   │   ├── gnomad-clinvar-variant-ids.live.json
│   │   ├── gnomad-constraint.live.json
│   │   ├── gnomad-cooccurrence.live.json
│   │   ├── gnomad-coverage.live.json
│   │   ├── gnomad-faf-gene-lists.live.json.gz
│   │   ├── gnomad-faf.live.json
│   │   ├── gnomad-list-populations.live.json
│   │   ├── gnomad-region-too-large.live.json
│   │   ├── gnomad-subsets.live.json
│   │   ├── gnomad-variant-clinvar-error.live.json
│   │   ├── gnomad-variant-coverage.live.json
│   │   └── pcsk9-gene-variants.live.json
│   ├── fuzz/
│   │   └── identifiers-and-responses.fuzz.test.ts
│   ├── helpers/
│   │   ├── definition-bytes.test.ts
│   │   ├── definition-bytes.ts
│   │   ├── fake-gnomad-coverage.ts
│   │   ├── fake-gnomad-graphql.ts
│   │   ├── live-consequences.ts
│   │   ├── live-constraint.ts
│   │   ├── live-cooccurrence.ts
│   │   ├── live-faf.ts
│   │   ├── live-subsets.ts
│   │   ├── live-variant-coverage.ts
│   │   ├── minimal-variant.ts
│   │   └── worker-resource-read.ts
│   ├── integration/
│   │   ├── absent-variants.integration.test.ts
│   │   ├── canvas-staging.integration.test.ts
│   │   ├── chromosome-scope.integration.test.ts
│   │   ├── clinvar-boundary.integration.test.ts
│   │   ├── concurrent-staging.integration.test.ts
│   │   ├── coverage-availability.integration.test.ts
│   │   ├── dataframe-tools.integration.test.ts
│   │   ├── error-contracts.integration.test.ts
│   │   ├── gene-annotations.integration.test.ts
│   │   ├── gnomad-boundary.integration.test.ts
│   │   ├── known-issues.integration.test.ts
│   │   ├── startup-config.integration.test.ts
│   │   ├── structural-mitochondrial-variants.integration.test.ts
│   │   ├── unresolved-correctness.integration.test.ts
│   │   └── upstream-errors.integration.test.ts
│   ├── prompts/
│   │   └── variant-triage.prompt.test.ts
│   ├── resources/
│   │   ├── gene-constraint.resource.test.ts
│   │   └── variant.resource.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── clinvar-service.test.ts
│   │   ├── gnomad-service.test.ts
│   │   ├── identifier-normalization.test.ts
│   │   ├── upstream-deadline.test.ts
│   │   ├── upstream-error.test.ts
│   │   ├── upstream-leak.e2e.test.ts
│   │   ├── upstream-user-agent.test.ts
│   │   └── variant-list-stream.test.ts
│   ├── smoke/
│   │   └── tool-surface.smoke.test.ts
│   ├── tools/
│   │   ├── blank-optionals.test.ts
│   │   ├── count-limit.test.ts
│   │   ├── definition-config.test.ts
│   │   ├── definition-statements.test.ts
│   │   ├── gnomad-dataframe-describe.test.ts
│   │   ├── gnomad-dataframe-drop.test.ts
│   │   ├── gnomad-dataframe-query.test.ts
│   │   ├── gnomad-get-coverage.test.ts
│   │   ├── gnomad-get-gene-constraint.test.ts
│   │   ├── gnomad-get-variant-cooccurrence.test.ts
│   │   ├── gnomad-get-variant.batch-config.test.ts
│   │   ├── gnomad-get-variant.test.ts
│   │   ├── gnomad-list-gene-variants.test.ts
│   │   ├── gnomad-search-clinvar.test.ts
│   │   ├── markdown-output.test.ts
│   │   └── variant-detail.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
