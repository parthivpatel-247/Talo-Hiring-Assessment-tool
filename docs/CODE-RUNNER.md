# Code-running server (any language)

Talo runs Python, JavaScript and SQL in the candidate's own browser. For Java, C++, C#,
Go, Kotlin, Ruby, TypeScript and C it needs a real machine: Hevo's own code-running
server. This page sets one up for free. Code: `src/lib/coderunner.ts`; server kit:
`runner/`.

Until the server is set up nothing changes: answers in those languages are saved and
AI-marked as before.

## What it does in Talo

- **Candidates (Part 1, Python and DSA questions):** with the server on, an answer in any
  of those languages gets **Run** (on input the candidate types) and, if the question
  has program examples, **Run on the examples** (each example's output is compared with
  the expected output). Runs are counted: 100 per test, 2 seconds apart. Retake resets
  the count. Nothing is saved and marks don't change.
- **Staff:** a question can have **hidden program tests**. After the test, **Check code on
  hidden tests** (Overview) runs each answer on them on the server, a few answers per
  call. The result goes into the candidate's code check, and the AI grader gets it as
  evidence, like the Python, JavaScript and SQL checks.
- **Program tests** are written in the question (Question bank → View → Program tests):
  ```
  5
  1 2 3 4 5
  ---
  15
  ===
  1
  7
  ---
  7
  ```
  Each test is the input, a line `---`, then the expected output; a line `===` separates
  tests. Trailing spaces and blank lines at the end are ignored. The candidate writes a
  whole program that reads the input and prints the answer, so say that in the question.
  Up to 3 examples (shown to candidates) and 8 hidden tests.
- Candidates never see the hidden tests.

## The server

Piston (open source, https://github.com/engineer-man/piston) runs each program in a
sandbox: no network, a process limit, 3 seconds to run and 10 to compile. Caddy sits in
front: it gets the HTTPS certificate and refuses any request without Talo's key.

Piston's public API closed to the public on 15 Feb 2026 and doesn't give keys to
college or hiring projects, so Hevo hosts its own.

### Where to run it, at no cost

Piston downloads ready-built language packages for **x86-64** machines and needs
**cgroup v2**. Free options, as of December 2026 (check each provider's current terms):

| Option | Machine | Notes |
|---|---|---|
| Google Cloud Always Free `e2-micro` | x86-64, 2 vCPU (shared), 1 GB | In us-west1, us-central1 or us-east1. Add 2–4 GB of swap. Recommended. |
| Oracle Cloud Always Free AMD `VM.Standard.E2.1.Micro` | x86-64, 1/8 OCPU, 1 GB | Works, but compiling Java or Kotlin is slow. Add swap. |
| Oracle Cloud Always Free Ampere A1 | **ARM64**, 2 OCPU, 12 GB | Fast, but Piston's packages are x86-64; not supported without rebuilding them. |
| A machine Hevo already runs | any x86-64 Linux with Docker | No extra cost. |

Both clouds ask for a card to verify the account. Oracle can reclaim an Always Free
machine that stays almost idle for 7 days; a weekly cron that runs `./smoke-test.sh`
keeps it in use.

A drive of about 100 candidates is light work: runs come only when a candidate presses
Run, and each takes well under a second for Python and a few seconds to compile Java.

### The quick way: Google Cloud's free VM and one script (about 20 minutes)

1. **The VM.** https://console.cloud.google.com → Compute Engine → VM instances →
   **Create instance**:
   - Name `talo-runner`; region **us-central1**, **us-west1** or **us-east1** (the free
     tier is only there); machine type **e2-micro**.
   - Boot disk: **Ubuntu 24.04 LTS** (x86/64), **30 GB** standard persistent disk.
   - Firewall: tick **Allow HTTP traffic** and **Allow HTTPS traffic**.
   - Create. (Google asks for a card to verify the account; the e2-micro in those regions
     is in the Always Free tier. Check the current terms on that page.)
2. **The script.** Click **SSH** on the new VM. In the SSH window, the gear or the
   **Upload file** button: upload `runner/setup.sh` from the Talo repo. Then run:

   ```bash
   bash setup.sh                    # address <VM IP>.sslip.io, no DNS needed
   # or: bash setup.sh run.<your domain>   after pointing that name at the VM's IP
   ```

   It installs Docker, adds swap, starts Piston and Caddy, installs every language
   (several minutes), checks each one over HTTPS, and prints two commands.
3. **Talo.** On your computer, in the Talo repo, run the two printed commands
   (`npx wrangler secret put CODE_RUNNER_URL` and `… CODE_RUNNER_KEY`), and the same with
   `--env staging` for staging.
4. **Check.** Talo admin → Access → **Site check → Test the code server**.

`runner/setup.sh` is generated from the other files in `runner/`
(`node scripts/runner-setup.mjs`; `npm test` checks it is up to date).

### Setting it up by hand

On the machine (Ubuntu 22.04 or later, which uses cgroup v2):

```bash
# 1. Docker
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker

# 2. Swap on a 1 GB machine
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# 3. The kit (copy the runner/ folder from the Talo repo)
cd runner
cp .env.example .env
#    RUNNER_DOMAIN: a DNS name pointing at this machine, e.g. run.<your domain>
#    RUNNER_KEY:    openssl rand -hex 32
nano .env

# 4. Start, install the languages, check
docker compose up -d
./install-languages.sh
./smoke-test.sh          # every line should say ok
```

Open ports 80 and 443 in the cloud firewall (Caddy needs 80 once for the certificate).

### Connecting Talo

```bash
npx wrangler secret put CODE_RUNNER_URL   # https://run.<your domain>
npx wrangler secret put CODE_RUNNER_KEY   # the RUNNER_KEY from .env
```

Then, in Talo admin:

1. Resumes → Assessment settings → **Candidates can run their code**, if you want Run on
   every answer. Questions with program examples get Run on the examples either way.
2. Add program tests to your DSA questions (Question bank → View).

### Limits and safety

- The server only runs code; it holds no candidate data. Talo sends the code and the
  input, and gets the output back.
- Submitted code can't reach the network (`PISTON_DISABLE_NETWORKING`), can't run longer
  than 3 seconds, and gets 256 MB of memory.
- The key is a Talo secret and in `.env` on the server, never in the repo.
- If the server is down, Run says so and the hidden-test check stops and keeps the
  rest for later. Grading still works, without that evidence.
- Talo's outgoing calls per request stay inside the Workers Free plan: at most 3 runs for
  a candidate's Run, and 3 answers × 8 tests for a staff check.

### If something fails

- `./smoke-test.sh` says FAIL for one language: run `./install-languages.sh` again; check
  `docker compose logs piston`.
- Everything fails with a certificate error: the DNS name doesn't point at the machine
  yet, or port 80 is closed.
- Talo says "refused the run (404)": the key in Talo and `.env` differ.
