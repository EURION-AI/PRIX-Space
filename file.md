# PRIX AI - Complete Feature Catalog

## Executive Summary

PRIX is an enterprise-grade AI-powered GitHub PR auditor and reviewer that leverages state-of-the-art LLMs via the Groq API to provide deep, automated code reviews. It detects logic bugs, security flaws, and architectural violations in real-time, and can automatically generate verified code fixes.

---

## Core Features

### 1. Intelligent Code Audits

**What It Does:**
PRIX performs deep analysis of pull request code changes to identify:
- Logic bugs and errors
- Security vulnerabilities
- Performance issues
- Null-safety problems
- Async/race condition issues
- Syntax errors
- Memory leaks
- Best-practice violations

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Loss Aversion** | Positions PRIX as protection against costly bugs reaching production - "Catch bugs before they catch you" |
| **Social Proof** | Automated detection creates a sense of safety through consistent, thorough coverage |
| **Authority** | Positions AI as an tireless expert reviewer that never misses a detail |
| **Trust Building** | Explicit confidence scores (High/Medium/Low) help users gauge reliability |

**Psychological Impact:** Users feel protected and confident knowing an expert is watching their code 24/7 without fatigue.

---

### 2. Automated Code Fixes (Remedy PRs)

**What It Does:**
When issues are detected, PRIX can automatically generate verified, lint-free code fixes and create pull requests with the corrections.

**Key Safeguards:**
- AST validation ensures fixes compile correctly
- Lint and syntax checking before PR creation
- Auto-PR limited to small changes (max 15 lines) for safety
- Higher confidence thresholds required for auto-PR vs. comments
- Maximum 5 auto-PRs per repository to prevent abuse

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Endowment Effect** | Users feel ownership of fixes before paying - free trial of improvements |
| **Reciprocity** | Giving free fixes creates psychological obligation to reciprocate |
| **Loss Aversion** | Framing fixes as "preventing bugs from reaching users" emphasizes what they'd miss |
| **Scarcity** | Limited auto-fix quota (5 free, 75 base, 200 pro) creates urgency to upgrade |

**Psychological Impact:** Transforms reviewing from criticism into collaboration - PRIX doesn't just point out problems, it helps solve them.

---

### 3. Multi-Tiered Model Routing (Groq Failover)

**What It Does:**
PRIX uses tiered model rotation to handle rate limits seamlessly:
- **Heavy Models:** `llama-3.3-70b-versatile`, `GPT-OSS-120b`, `kimi-k2` - for complex diffs
- **Light Models:** `llama-3.1-8b-instant`, `groq/compound` - for simple changes
- **Security Models:** `llama-guard` variants - for vulnerability detection

**Smart Routing:**
- Small diffs (≤5 lines) → Light model
- Trivial changes → Light model
- Complex changes → Heavy model
- Automatic fallback on 429 rate limits

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Hick's Law** | Simplifies decision-making - "PRIX automatically uses the right model for each PR" |
| **Optimization** | Positions product as intelligent and efficient |
| **Value Perception** | Faster reviews + lower costs = better value proposition |

**Psychological Impact:** Removes cognitive load - users don't have to think about technical details, PRIX handles it.

---

### 4. Semantic Deduplication (No Spam)

**What It Does:**
Prevents duplicate comments by hashing normalized issue signatures. Uses semantic meaning, not exact text matching - detects when the same issue is reported multiple ways.

**Features:**
- N-gram Jaccard similarity for paraphrase detection
- Redis-backed distributed deduplication
- In-memory fallback when Redis unavailable
- Fuzzy line range matching (within 5 lines)

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Paradox of Choice** | Reduces noise - "You see only unique, actionable issues" |
| **Reciprocity** | Respects developers' time by not spamming |
| **Trust** | Demonstrates intelligence and consideration |

**Psychological Impact:** Developers appreciate being treated as intelligent beings who can handle one clear message rather than repetitive notifications.

---

### 5. Intelligent File Filtering

**What It Does:**
Smart file classification system prevents token waste on:
- Generated files (`dist/`, `build/`, `.next/`)
- Dependency artifacts (`node_modules/`, `vendor/`)
- Lockfiles (`package-lock.json`, `yarn.lock`)
- Binary assets (images, fonts, PDFs)
- IDE configurations (`.vscode/`, `.idea/`)

**Token Savings:**
- Skips ~1000+ tokens per ignored file
- Generates lightweight recommendations for important skips

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Efficiency** | "Focuses on what matters - your code, not dependencies" |
| **Reciprocity** | Saves tokens = saves money = perceived value |
| **Loss Aversion** | "Don't waste your tokens on files that don't need review" |

**Psychological Impact:** Signals that PRIX is thoughtful and efficient, not a brute-force tool.

---

### 6. Diff Size Protection

**What It Does:**
Prevents abuse and ensures quality reviews with configurable limits:
- Max 4,000 chars per file diff
- Max 15,000 chars total per PR
- Max 100,000 chars per file
- Automatic skipping of generated file patterns

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Commitment & Consistency** | Fair limits that apply to everyone create trust |
| **Fairness** | "We protect your resources from oversized PRs" |
| **Boundary Setting** | Clear expectations prevent misunderstandings |

**Psychological Impact:** Users trust a system with clear boundaries more than one with unlimited appetite.

---

### 7. Subscription & Eligibility Management

**What It Does:**
Tiered access control with "on-the-fly" monthly resets:
- **Free Tier:** 5 PRs/month, public repos only, 5 auto-fixes
- **Base Tier:** 75 auto-fixes/month
- **Pro Tier:** 200 auto-fixes/month

**Features:**
- Repository-level selection
- Monthly usage tracking with automatic reset
- Per-repository quota tracking
- Upgrade prompts when limits reached

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Anchoring** | Free tier establishes baseline value before premium tiers |
| **Scarcity** | "5 free PRs/month" creates perceived limited availability |
| **Loss Aversion** | "Don't let your free reviews expire" |
| **Good-Better-Best** | Clear tier structure helps buyers justify upgrade decision |
| **Commitment Device** | Monthly reset creates recurring engagement hook |

**Psychological Impact:** Creates a natural customer journey from free → base → pro based on usage growth.

---

### 8. Hard Rate Limiting

**What It Does:**
Prevents abuse at multiple levels:
- Per-user: 50 reviews/hour, 100 comments/hour
- Per-repo: 50 reviews/hour
- Per-PR: 20 reviews/hour
- Per-user: 1M tokens/hour

**Redis-backed** with in-memory fallback for reliability.

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Fairness** | "Everyone gets fair access - no one can monopolize resources" |
| **Trust** | Limits protect legitimate users from abuse |
| **Perceived Value** | Rate limits frame reviews as valuable, finite resources |

**Psychological Impact:** Users trust the platform more knowing there are protections against bad actors.

---

### 9. Persistent Telemetry & Learning

**What It Does:**
Built-in analytics that track and adapt:
- Daily stats: parse rates, confidence distributions, LGTM rates
- Learning stats: acceptance/rejection/modification ratios
- Adaptive confidence weights that evolve based on outcomes
- PR success rate tracking

**Self-Improvement Loop:**
- Low acceptance ratio → increase AST validation weight
- High acceptance ratio → increase LLM confidence weight

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Competence** | "PRIX learns and improves from every review" |
| **Trust** | Transparency about metrics builds confidence |
| **Evolution** | "We measure, we improve, we deliver better results" |

**Psychological Impact:** Positions PRIX as a living, learning system rather than static software.

---

### 10. Context Isolation (AsyncLocalStorage)

**What It Does:**
Node.js AsyncLocalStorage ensures:
- PR execution threads are isolated safely
- No cross-contamination of state between concurrent reviews
- Thread-safe context access from anywhere in codebase

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Reliability** | "Enterprise-grade isolation for concurrent operations" |
| **Trust** | Technical robustness signals production-readiness |
| **Security** | Isolation = protection of user data |

**Psychological Impact:** Enterprise buyers need to trust the technical foundation before trusting the product.

---

### 11. Repository Sandbox (Secure Cloning)

**What It Does:**
- Clones repos into unique temporary directories per audit
- Uses shallow clone (`--depth=1`) for speed
- Fetches only specific commits needed
- Configures git user for Remedy PR operations
- Cleans up temporary directories after analysis

**Security Features:**
- Token never logged (uses `--quiet`)
- Installation tokens used for cloning
- Shell injection prevention via argument arrays

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Security** | "Your code is safe - isolated analysis, never stored permanently" |
| **Trust** | Visible security practices build confidence |
| **Privacy** | "We don't keep your code - we just analyze it and leave" |

**Psychological Impact:** Security-conscious developers need reassurance that their valuable IP is protected.

---

### 12. Structured Output Validation

**What It Does:**
JSON schemas validate LLM responses before use:
- Strict schema validation for `ReviewResponse`
- Confidence scores (0-1 scale)
- Severity levels (critical, major, minor, info)
- Issue types (security, bug, performance, etc.)
- Fallback parsing when JSON fails

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Reliability** | "We validate AI outputs - you get structured, dependable results" |
| **Trust** | Reduces risk of hallucinated or malformed responses |
| **Quality** | "Enterprise-grade validation of AI outputs" |

**Psychological Impact:** Developers trust AI more when they know outputs are validated, not raw.

---

### 13. Confidence Scoring System

**What It Does:**
Multi-factor confidence calculation combining:
- **Parser confidence** (adaptive weight ~25%)
- **LLM confidence** (adaptive weight ~15%)
- **Remedy validation** (adaptive weight ~40%)
- **Review indicators** (adaptive weight ~20%)

**Output Display:**
- High (≥70%) = Green ✅
- Medium (40-70%) = Yellow ⚠️
- Low (<40%) = Red ❌
- Explicit percentage shown

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Transparency** | "We show our confidence - no black box" |
| **Loss Aversion** | Low confidence items flagged clearly for human review |
| **Control** | Users can decide how to act based on confidence level |
| **Framing** | Same fact, different presentation - confidence makes it actionable |

**Psychological Impact:** Developers feel in control because they know how certain each finding is.

---

### 14. Command Interface (!prix)

**What It Does:**
Natural GitHub comment interface:
- `!prix review` - Request a review
- `!prix fix` - Generate fixes for issues
- `!prix plan` - Create implementation plan
- `!prix help` - Get help

**Tier-Based Access:**
- `plan` and `help` - Available to all
- `fix` and `review` - Requires starter tier or higher

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Friction Reduction** | Natural language commands = low learning curve |
| **Accessibility** | Help available anytime = confidence to try |
| **Gradual Commitment** | "Start with free plan commands, upgrade as needed" |
| **Empowerment** | "You control when PRIX activates" |

**Psychological Impact:** Low barrier to entry - anyone can try it with a simple comment.

---

### 15. Issue Planning System

**What It Does:**
Multi-stage selective retrieval for implementation planning:
- Repository structure analysis
- Relevant file prediction with confidence
- Phase-based planning (1-5 phases based on tier)
- Complexity assessment
- Testing checklists

**Tier Limits:**
| Tier | Max Phases | Max Files | Max Chars |
|------|-----------|-----------|-----------|
| Free | 1 | 5 | 30,000 |
| Starter | 3 | 15 | 80,000 |
| Pro | 5 | 50 | 150,000 |

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Jobs to Be Done** | Focuses on completing work, not just reviewing |
| **Sunk Cost** | Planning encourages commitment to the solution |
| **Goal Gradient** | "Here's your plan - almost there!" |
| **Progress** | Breaking into phases makes large changes feel achievable |

**Psychological Impact:** Transforms PRIX from reactive critic to proactive partner.

---

### 16. Auto-Fix Quota Management

**What It Does:**
Tracks and enforces auto-fix limits per repository:
- Monthly quota resets
- Per-repo tracking
- Upgrade prompts when exhausted
- Visual remaining count

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Scarcity** | Limited fixes create urgency to use wisely |
| **Anchoring** | "You have 5 free fixes" vs. premium alternatives |
| **Loss Aversion** | "Don't lose your unused fixes at month end" |
| **Gamification** | Visible remaining count creates light engagement |

**Psychological Impact:** Creates healthy engagement without feeling manipulative.

---

### 17. Static Analysis Pre-Filtering

**What It Does:**
Runs deterministic checks before LLM review:
- Syntax balance (parentheses, braces, brackets)
- Language-specific patterns (Python, JS/TS)
- Findings injected into LLM prompt as context

**Benefits:**
- Catches obvious issues instantly
- Provides additional context to LLM
- Reduces LLM load for simple cases

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Efficiency** | "Best of both worlds - fast deterministic checks + smart AI" |
| **Value** | Faster = cheaper = better value |
| **Trust** | Hybrid approach is more reliable than pure AI |

**Psychological Impact:** Hybrid approach reassures skeptics that AI isn't making critical errors on obvious stuff.

---

### 18. Text Normalization & Sanitization

**What It Does:**
- UTF-8 sanitization (removes invalid characters)
- Markdown stripping for plain text
- Language normalization
- Prompt injection prevention
- Special token removal

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Security** | "We protect against prompt injection attacks" |
| **Reliability** | Consistent output regardless of input quirks |
| **Trust** | Security measures visible = trust |

**Psychological Impact:** Security-conscious teams need assurance their AI isn't vulnerable to attacks.

---

### 19. Multi-Language Support

**What It Does:**
Localized output based on user preference:
- English (en-US) default
- Configurable language setting
- ISO code compliance in AI prompts

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Localization** | "PRIX speaks your language" |
| **Accessibility** | Non-English teams feel included |
| **Personalization** | Configurable to user preference |

**Psychological Impact:** Global appeal - PRIX works for teams worldwide.

---

### 20. Comprehensive Analytics Tracking

**What It Does:**
Event-based analytics for:
- Review events
- Error tracking
- Performance metrics
- User behavior patterns

**Marketing Psychology Angles:**

| Principle | Application |
|-----------|-------------|
| **Transparency** | "We measure everything to improve" |
| **Accountability** | Data-driven decisions = reliable product |
| **Improvement** | "We're always getting better" |

**Psychological Impact:** Users trust products that demonstrate commitment to measurement and improvement.

---

## Psychological Framework Summary

### Primary Mental Models Used

| Mental Model | Features Applied To |
|--------------|---------------------|
| **Loss Aversion** | Security bugs, missed fixes, production errors |
| **Reciprocity** | Free fixes, free trials, value-first approach |
| **Social Proof** | Usage metrics, acceptance rates, enterprise customers |
| **Scarcity** | Limited PRs, limited auto-fixes, time-based resets |
| **Anchoring** | Free tier baseline, pricing tiers |
| **Commitment & Consistency** | Rate limits, fair access |
| **Hick's Law** | Smart model routing, auto-selection |
| **Paradox of Choice** | Deduplication, filtered noise |
| **Endowment Effect** | Auto-fixes felt as "owned" before paying |
| **Trust Framework** | Security, isolation, validation |

### Buyer Journey Alignment

```
AWARENESS → "Catch bugs before they catch you"
    ↓
INTEREST → "AI-powered review, not just comments"
    ↓
CONSIDERATION → "5 free PRs to try"
    ↓
CONVERSION → "Your fixes are ready"
    ↓
RETENTION → "Monthly reset, come back"
    ↓
ADVOCACY → "Share your success stories"
```

### Key Value Propositions by Audience

| Audience | Primary Value | Psychological Trigger |
|----------|--------------|----------------------|
| Solo Developers | Speed + Quality | Efficiency |
| Small Teams | Cost savings | Reciprocity |
| Enterprises | Security + Reliability | Trust |
| CTOs | Technical excellence | Authority |
| DevOps | Integration simplicity | Friction reduction |

---

## Competitive Differentiation

| Feature | Traditional Code Review | PRIX AI |
|---------|------------------------|---------|
| Human fatigue | Yes | No |
| Consistency | Varies | Uniform |
| Speed | Hours/Days | Minutes |
| Cost | High (human hours) | Low (API tokens) |
| 24/7 Availability | No | Yes |
| Security vulnerabilities | Human miss rate | AI coverage |
| Learning/Improvement | No | Yes (telemetry) |
| Auto-fixes | No | Yes |

---

## Summary

PRIX AI represents a comprehensive application of marketing psychology principles, combining:

1. **Behavioral Science** - Loss aversion, reciprocity, scarcity applied throughout
2. **Trust Engineering** - Security, validation, transparency at every layer
3. **Value Communication** - Clear tiers, visible savings, demonstrable ROI
4. **Cognitive Load Reduction** - Smart defaults, automatic routing, clear confidence
5. **Customer Journey Design** - Natural progression from free to paid based on usage

The product doesn't just use AI to review code - it uses psychology to sell, retain, and grow its user base while delivering genuine technical value.

---

*Document generated from codebase analysis*
*PRIX AI - Enterprise-Grade AI PR Auditor & Reviewer*
*https://prixai.xyz*
