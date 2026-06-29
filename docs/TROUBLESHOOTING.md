# Troubleshooting

## Common Issues

### Skill Not Loading

**Symptom:** `/seo` command not recognized

**Solutions:**

1. Verify installation:
```bash
ls ~/.claude/skills/seo/SKILL.md
```

2. Check SKILL.md has proper frontmatter:
```bash
head -5 ~/.claude/skills/seo/SKILL.md
```
Should start with `---` followed by YAML.

3. Restart Claude Code:
```bash
claude
```

4. Re-run installer:

Caution: Prefer downloading, inspecting, then running remote scripts; the pipe-to-shell form below is the less-safe convenience option.

```bash
curl -fsSL https://raw.githubusercontent.com/AgriciDaniel/claude-seo/main/install.sh | bash
```

---

### Node.js Dependency Errors

**Symptom:** `Cannot find package 'cheerio'` (or similar) when running a script

**Solution:**

Dependencies are installed into `~/.claude/skills/seo/node_modules/`. Try:

```bash
cd ~/.claude/skills/seo && npm install --omit=dev
```

### package.json Not Found

**Symptom:** `No such file: package.json` after install

**Solution:** `package.json` is copied to the skill directory during install:

```bash
ls ~/.claude/skills/seo/package.json
```

If missing, download it directly:
```bash
curl -fsSL https://raw.githubusercontent.com/AgriciDaniel/claude-seo/main/package.json \
  -o ~/.claude/skills/seo/package.json
cd ~/.claude/skills/seo && npm install --omit=dev
```

### Windows Node.js Detection Issues

**Symptom:** `node is not recognized` or wrong Node.js version detected

**Solution:** `install.ps1` requires Node.js 24+ on `PATH`. If it isn't found:

1. Install Node.js from [nodejs.org](https://nodejs.org/) and ensure the installer adds it to `PATH`
2. Verify with `node --version` (must report 22 or higher; 24 LTS recommended)
3. Restart the terminal so the updated `PATH` takes effect

---

### Playwright Screenshot Errors

**Symptom:** `browserType.launch: Executable doesn't exist`

**Solution:**
```bash
node ~/.claude/skills/seo/node_modules/.bin/playwright install chromium
```

If that fails, reinstall the Playwright package first:
```bash
cd ~/.claude/skills/seo && npm install playwright && node node_modules/.bin/playwright install chromium
```

---

### Permission Denied Errors

**Symptom:** `Permission denied` when running `npm install`

**Solution:** Fix ownership of the skill directory:
```bash
chown -R "$(whoami)" ~/.claude/skills/seo
```

---

---

### Subagent Not Found

**Symptom:** `Agent 'seo-technical' not found`

**Solution:**

1. Verify agent files exist:
```bash
ls ~/.claude/agents/seo-*.md
```

2. Check agent frontmatter:
```bash
head -5 ~/.claude/agents/seo-technical.md
```

3. Re-install agents:
```bash
cp /path/to/claude-seo/agents/*.md ~/.claude/agents/
```

---

### Timeout Errors

**Symptom:** `Request timed out after 30 seconds`

**Solutions:**

1. The target site may be slow: try again
2. Increase timeout in script calls
3. Check your network connection
4. Some sites block automated requests

---

### Schema Validation False Positives

**Symptom:** Hook blocks valid schema

**Check:**

1. Ensure placeholders are replaced
2. Verify @context is `https://schema.org`
3. Check for deprecated types (HowTo, SpecialAnnouncement)
4. Validate at [Google's Rich Results Test](https://search.google.com/test/rich-results)

---

### Slow Audit Performance

**Symptom:** Full audit takes too long

**Solutions:**

1. Audit crawls up to 500 pages: large sites take time
2. Subagents run in parallel to speed up analysis
3. For faster checks, use `/seo page` on specific URLs
4. Check if site has slow response times

---

## Getting Help

1. **Check the docs:** Review [COMMANDS.md](COMMANDS.md) and [ARCHITECTURE.md](ARCHITECTURE.md)

2. **GitHub Issues:** Report bugs at the repository

3. **Logs:** Check Claude Code's output for error details

## Debug Mode

To see detailed output, check Claude Code's internal logs or run scripts directly:

```bash
# Test fetch
node ~/.claude/skills/seo/scripts/fetch_page.js https://example.com

# Test parse
node ~/.claude/skills/seo/scripts/parse_html.js page.html --json

# Test screenshot
node ~/.claude/skills/seo/scripts/capture_screenshot.js https://example.com
```
