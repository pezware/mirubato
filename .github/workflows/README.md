# GitHub Actions Workflows

## Workflows Overview

### 1. CI (`ci.yml`)

- **Trigger**: Push to main/develop, Pull requests
- **Purpose**: Lint, type check, and test code
- **Jobs**: ESLint, Prettier, TypeScript checks, unit and E2E tests, builds
- **Staging Check**: Waits for the five Cloudflare staging builds, then checks that staging answers
- **Agent Review**: A fresh agent reviews every pull request on each push, except from forks and Dependabot; blocking findings fail it
- **CI Success**: Sums up all jobs; this is the check that `main` requires

### 2. Deploy Dashboard (`deploy-dashboard.yml`)

- **Trigger**: Push to main branch
- **Purpose**: Deploy dashboard to GitHub Pages
- **Security**: Uses GitHub token for deployment

### 3. Validate Translations (`validate-translations.yml`)

- **Trigger**: Push to main, Pull requests, Manual
- **Purpose**: Ensure i18n translations are complete
- **Checks**: Missing keys, consistency across languages

### 4. Auto-merge (`auto-merge.yml`)

- **Trigger**: Pull requests to main
- **Purpose**: Approve pull requests from organization members and Claude Code and turn on auto-merge
- **Left for a person**: Drafts, forks, other bots, authors outside the organization, and changes to `.github/`
- **To hold a pull request back**: Keep it a draft, or click "Disable auto-merge"
- **Needs**: "Allow auto-merge" on, and `CI Success` and `CodeQL` required on main. It stops with an error if they are not required
- **Also needs**: A policy in Settings → Actions → Policies that allows the event `pull_request_target` for this file. GitHub blocks that event in public repositories by default, and the run then ends as "Startup failure" without any logs

## Security Notes

Since this is a **public repository**, all workflows are designed to:

1. **Never log sensitive data** - All database outputs suppressed
2. **Use GitHub Secrets** - No hardcoded credentials
3. **Mask sensitive values** - Even counts are masked
4. **Encrypt at rest** - Backups are always encrypted

## Required Secrets

Configure in Settings → Secrets → Actions:

- `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`: Pays for the agent review (`ci.yml`)
- `MERGE_APP_CLIENT_ID` (a variable, not a secret): Client ID of the GitHub App that approves and merges (`auto-merge.yml`)

The app has no stored key. Its workload federation policy trusts only `auto-merge.yml` on `main`, for the event `pull_request_target`. The job runs in the environment `auto-merge`, which admits only `main`.

## Manual Workflow Triggers

Some workflows can be triggered manually:

1. Go to Actions tab
2. Select the workflow
3. Click "Run workflow"
4. Fill in any inputs
5. Click "Run workflow" button

## Workflow Permissions

All workflows use minimal permissions:

- `contents: read` - Read repository
- `actions: read` - Read workflow status
- No write permissions unless absolutely necessary

## Adding New Workflows

When adding workflows to this public repo:

1. **Never echo secrets** or sensitive data
2. **Use `set +x`** to disable command echo
3. **Redirect output** to /dev/null for sensitive commands
4. **Mask values** with `::add-mask::`
5. **Test locally** first if possible
6. **Document** required secrets and permissions

## Monitoring

- Check Actions tab for workflow status
- Artifacts available for download
- Workflow runs retained for 90 days

## Support

For workflow issues:

1. Check the specific workflow file
2. Review action logs (data is suppressed)
3. Verify secrets are configured
4. Create an issue with details
