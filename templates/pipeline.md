# Crawl-Job — Evaluation Pipeline
# =================================
#
# Pipeline of job offers pending evaluation and already processed.
#
# ## Pendientes (Pending)
# Offers waiting to be evaluated by the batch runner. Format:
#   - [ ] {url} | {company} | {role}
#
# ## Procesadas (Processed)
# Offers already evaluated and reconciled. Format:
#   - [x] [{report_num}](reports/{filename}) | {url} | {company} | {role} | {score}/5 | PDF {✅|❌}
#
# The reconcile command (`tracker reconcile`) automatically moves entries
# from Pendientes → Procesadas when batch-state.tsv records a completed
# evaluation for the URL.
#
# To reset, delete the Procesadas section — Pendientes entries will be
# re-evaluated on the next batch run.

## Pendientes

# Example pending entries (remove and replace with real URLs):
# - [ ] https://jobs.ashbyhq.com/acme/senior-engineer | Acme Corp | Senior Software Engineer
# - [ ] https://boards.greenhouse.io/beta | Beta Inc | Full Stack Developer
# - [ ] https://jobs.lever.co/gamma/data-scientist | Gamma AI | Data Scientist

## Procesadas

# Entries here are managed by `tracker reconcile`. No manual editing needed.
# Example processed entries (for reference):
# - [x] [1](reports/1-acme-senior-engineer.md) | https://jobs.ashbyhq.com/acme/senior-engineer | Acme Corp | Senior Software Engineer | 4.2/5 | PDF ✅
