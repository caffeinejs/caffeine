---
name: review-change
description: "Review a standard change to the caffeinejs monorepo, a change to its agent docs or skills, or any diff you are asked to review, against AGENTS.md and CONVENTIONS.md, after implementing and before reporting it done, committing or pushing. On your own diff, the reviewers your Agent coordination setup names, or a sub-agent with a fresh context when it names none, run one review round, and you fix what they find once; on someone else's diff, the reviewers your setup names run the review, or you do when it names none."
---

# Review a change

Use before handing over a standard change, or a change to an agent doc or a skill (`AGENTS.md` § Size the change), and
whenever you are asked to review a diff. It finds what the author read past: a defect, a rule broken, an existing type
duplicated, a test in another file's test file.

The author's own checks do not replace the review: an author reads the rules through their own reasons for bending
them. On your own diff, follow **Author**, which hands the review to reviewers with a fresh context. As one of those
reviewers, follow **Reviewer**. On someone else's diff, when your `Agent coordination` setup names reviewers, start
them as Author step 3 says, with the review you were asked for as the request, and report their findings without
fixing any. When it names none, follow **Reviewer** yourself.

A review is done when the checks pass and no blocking finding is open. A fresh reviewer always finds something, so a
round is never repeated to get a clean one.

## Severity

Every finding has one, and the Author acts on it:

- **blocking**: the change does something wrong that a caller, a user or CI can observe: wrong behavior, a security or
  data-loss risk, a required check that fails or did not run, or a decision of the user that the diff does not follow.
  A defect is blocking only when the finding names the input and the wrong result, traced in the code.
- **should-fix**: a line the diff adds or changes breaks a rule of `AGENTS.md` or `CONVENTIONS.md`; a TSDoc or a
  message it adds states something false; or a defect the reviewer suspects and did not trace.
- **nit**: everything else a reviewer would still mention, and a defect that only misuse reaches.

**Misuse** is application code or configuration that the types or the TSDoc rule out, or that no working application
has a reason to write. A defect only misuse reaches is a nit however wrong the result: guarding against every mistake
never ends. The finding names the mistake; when it cannot, the defect is not misuse. Never misuse:

- what comes from outside the application: a request, a token, a message, an upstream's answer;
- a correct use that is rare: an unusual mix of supported options, concurrent calls, a failure, a shutdown. Rarity
  alone never lowers a severity;
- a mistake the API makes easy and does not report, when it opens a security hole or loses data.

When unsure between two severities, give the lower one.

## Author

1. **Run the checks** `CONVENTIONS.md` § Checks names for the scope of the diff, and fix them until they
   pass.
2. Skip this step when your `Agent coordination` setup names reviewers: they do the whole review. **Run your tool's bug
   review** where it has one, such as `/code-review` in Claude Code, without letting it change files. Give each defect
   it finds a severity (§ Severity) and fix all but the nits, test-first (`CONVENTIONS.md` § Tests), then rerun the
   checks. Skip it when the diff changes only tests and `*.md` files, and say so in the reviewers' prompt. Run a cleanup
   command such as `/simplify` only when the user asks for it: it proposes refactors, which Working rules: Minimum
   change keeps out of the diff.
3. **Start the reviewers in parallel, each with a fresh context:** every reviewer your `Agent coordination` setup names
   (`AGENTS.md` § Agent coordination), or, when it names none, one reviewer sub-agent. In Claude Code the sub-agent is
   the Agent tool with the sub-agent type your setup names for the `yours` tier, `general-purpose` when it names none,
   never `fork`, which inherits your context. Run a named reviewer with its command, from the repository root:
   `<model>` and `<effort>` from its row, `<prompt file>` the prompt written to a file outside the working tree,
   `<report file>` a new path outside it for each reviewer and round, which you read when the command exits. Every
   reviewer gets the same prompt, which holds only:
   - the request and every decision the user made since, in the user's words, with each decision of a plan the user
     approved;
   - the base commit, and the checks and review commands you ran or skipped, with their result;
   - "Load the `review-change` skill and follow its Reviewer part on this diff. Change no file. Report the findings."

   Never your plan's reasoning, why you chose a design, or why a rule does not apply: the reviewer judges the diff
   against the rules and the user's decisions, not against your argument.

   A named reviewer that cannot run (not installed, not signed in, exits with an error or without a report) leaves
   the round incomplete: stop and ask the user, with its error. So does one still running when every other reviewer
   has reported and 10 minutes have passed since you started it: ask whether to keep waiting, or to stop it, wait
   until its process has exited, and go on without it.
4. **Wait until every reviewer has reported**, or the user has told you to go on without one, before the first fix: a
   reviewer still running reads the working tree. Then act on each finding by its severity:
   - **blocking**: fix it, test-first for a defect (`CONVENTIONS.md` § Tests);
   - **should-fix**: fix it once, test-first for a suspected defect;
   - **nit**: change nothing, and list it in the report.

   A finding several reviewers raise is fixed once; findings that contradict each other go to the user. A finding you
   reject, or a defect whose test you cannot make fail, goes to the user with your reason; never drop one silently.
   Then rerun the checks.
5. **Check the fixes once, and only when the round had a blocking finding.** A round with none is the last: the checks
   cover its fixes, not another review. Otherwise start, in parallel and each with a fresh context, the
   reviewers step 3 names, even one that did not report there, run as step 3 says, with a new report file each. Every
   one gets the same prompt: what step 3 lists, each blocking finding as it was reported, the files and lines each fix
   changed, and: "Load the `review-change` skill and follow its Reviewer part on these fixes only: is each finding
   fixed, and did its fix break anything? Raise nothing outside the lines named and the code that calls them. Change
   no file." A named reviewer that cannot run or overruns is handled as in step 3. Wait for every reviewer and act on
   what they report as in step 4. This is the last round, whatever they find: a blocking finding still open goes to the
   user, and you start no further round unless the user asks for one.
6. **Report** what each reviewer found in each round, any reviewer that did not report and why, what you fixed or
   rejected, and the nits you left. Say whether the change is ready to hand over. Do not offer another round.

A tool with no sub-agents, when the setup names no reviewer: re-read the rule files before you look at the diff, follow
Reviewer yourself, and tell the user the review ran in the author's context (Working rules: Report what is true).

## Reviewer

A review is done when it has covered each item below, in order. They are the review's success criteria, not a script
to recite. Change no file. A review that finds nothing is a valid result: never raise a severity, or reach for a nit,
to have something to report.

1. **Get the diff.** Use the base commit you were given. Without one, run `git fetch origin main`: a clone's
   `origin/main` lags until it is fetched. Then run `git merge-base HEAD origin/main`. It must print a commit. In a
   shallow clone it can print nothing, and an empty base makes `git diff` show only unstaged changes; deepen the clone
   (`git fetch --deepen=200 origin main`) and retry rather than review an empty diff. Then run `git diff <base>`, and
   `git status` for files not yet tracked. List the changed files.
2. **Read the rules now:** `AGENTS.md` whole; for each changed file, the section the `AGENTS.md` Rule map names.
3. **Check the scope.** The diff does what the request asked and nothing more: no unrequested option, refactor or file.
   A decision the prompt lists is settled: check that the diff follows it, and do not reopen it.
4. **Check each file** against its sections and `AGENTS.md` § Working rules.
5. **Check the behavior.** Trace what the change does for the inputs its callers send, failures included, and compare
   it with the request.
6. **Check the design**, which a file-by-file pass misses:
   - a new type, helper or context object where one already existed;
   - a field, branch, option or piece of state no requirement needs;
   - one capability's code spread over several modules of one layer, or a file's tests in another file's test file;
   - a public signature typed with a type from a `_` module;
   - a test the diff adds or changes that still passes with the behavior it names broken: name the change to the
     source that leaves it green;
   - debug output, a TODO or a stray file left behind.
7. **Check the checks.** The ones `CONVENTIONS.md` § Checks names for the scope of the diff ran, and passed.
   Judge them from the results you were given, and name any that is missing. Never run `make check` or `lint:fix`
   yourself: they write files.
   When no Author started you, also run your tool's bug review that changes nothing, such as `/code-review` without
   `--fix`.
8. **Leave out** what is not a finding:
   - what a lint, a formatter, a type or a test enforces, since the checks passed: line width, import order, a missing
     `.js`;
   - a line the diff did not add or change, unless the change made it wrong;
   - a preference no rule states, or another way to write what works;
   - a decision the prompt lists.
9. **Report** each finding as `file:line`, its severity (§ Severity) and the fix; for a rule, the rule quoted; for a
   defect, the input and the wrong result. Say "no findings" only after listing the rules you checked.
