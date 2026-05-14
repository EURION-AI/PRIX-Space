# PRIX AI — Production Deployment Guide

## 🚀 Quick Deploy

### 1. Environment Variables

```bash
# Public Variables
CREATE_REMEDY_PR=false
ENABLE_AUTO_PR=false
API_BASE_URL=https://openrouter.ai/api/v1

# Private Secrets
OPENROUTER_API_KEY=your_openrouter_api_key
APP_ID=your_github_app_id
PRIVATE_KEY=your_github_app_private_key
WEBHOOK_SECRET=your_github_webhook_secret
DATABASE_URL=your_database_url
```

### 2. Deploy to Cloud (Railway/Render)

```bash
# Railway
git push railway main

# Render
# Connect GitHub repo → Auto-deploy on push to main
```

### 3. Verify Deployment

Check logs for:
```
[ANALYTICS] {"timestamp":"...","event":"SERVICE_STARTED"}
[SENTRY] Initialized
PRIX Service Started
```

---

## 📊 Monitoring

### Logs to Watch

```bash
# Key events
[ANALYTICS] {"event":"PR_REVIEW_STARTED",...}
[ANALYTICS] {"event":"PR_REVIEW_COMPLETED",...}
[ANALYTICS] {"event":"AUTO_PR_SUCCESS",...}
[ANALYTICS] {"event":"AUTO_PR_ACCEPTED",...}

# Errors
[ANALYTICS] {"event":"ERROR",...}
```

### Sentry Alerts

Configure alerts for:
- `AUTO_PR_FAILED` events
- Webhook handling errors
- LLM API failures

---

## 🔒 Security Checklist

- [ ] `WEBHOOK_SECRET` set (GitHub webhook verification)
- [ ] `PRIVATE_KEY` properly formatted (literal `\n` replaced with newlines)
- [ ] `ENABLE_AUTO_PR` explicitly set to `true` (opt-in required)
- [ ] No secrets in logs (automatically filtered)

---

## 🐛 Troubleshooting

| Issue | Solution |
|-------|----------|
| "Webhook verification failed" | Check `WEBHOOK_SECRET` matches GitHub App settings |
| "PR creation failed" | Ensure GitHub App has `contents:write` and `pull_requests:write` permissions |
| "LLM API error" | Verify `OPENROUTER_API_KEY` is valid and has quota |
| High error rate | Check Sentry for stack traces |

---

## 📈 Scaling (When Needed)

**Current:** Single instance, in-memory rate limiting

**Future (only when hitting limits):**
- Add Redis for distributed rate limiting
- Queue for webhook processing
- Multi-region deployment

**Do NOT add until:**
- > 100 PRs/hour sustained
- Webhook timeouts observed
- Memory usage > 80%

---

## 📝 What NOT to Build

Following lean production principles:

❌ **Not Implemented:**
- Staging environments
- Complex CI/CD pipelines
- Redis/caching layer
- Queue systems
- Dashboards
- Incident response automation

✅ **What We Have:**
- CI: TypeScript check + optional lint
- Error tracking: Sentry
- Analytics: Structured logging
- Deployment: Auto-deploy on push
- Monitoring: Log-based

---

## 🎯 Success Metrics

- CI passes on all commits
- Zero silent failures (all errors logged to Sentry)
- Auto-PR success rate > 70%
- Average review time < 2 minutes

---

Last updated: 2026-05-04
