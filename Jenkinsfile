// ---------------------------------------------------------------------------
// UniDash on Jenkins
// ---------------------------------------------------------------------------
// All of CI and CD: lint, both test suites under their coverage floors, the
// build and its budgets, the dependency audits, a secret scan, both images
// built and scanned, the end-to-end smoke test, and on
// main the deploy, with a rollback when the new stack is not healthy.
// A failing stage does not stop the run (KEEP_GOING, on by default): every
// stage reports, and Deploy is the one that refuses a failed build.
//
// THE AGENT runs in a container and drives its host's Docker through the
// socket (/var/run/docker.sock mounted in) for every stage but Deploy, which
// drives the UniDash server's Docker over SSH. It needs git, ssh and the docker CLI with the compose plugin; Jenkins needs the
// Docker Pipeline and JUnit plugins. Its workspace must be on a volume of the
// agent container: Docker Pipeline hands it to each stage's container with
// --volumes-from.
//
// Raise the image pins together with the Dockerfiles.
// ---------------------------------------------------------------------------

def NODE_IMAGE = 'node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6'
def PYTHON_IMAGE = 'python:3.13-slim@sha256:7c61056e61ac89e852de05f3dc6fa51a6dd2181797bceed46aa725dd7cb2cd3b'
def POSTGRES_IMAGE = 'postgres:18-alpine@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873'
def PROMETHEUS_IMAGE = 'prom/prometheus:v3.15.0@sha256:efd719c99d83b060d9daefdcf00360461adf279f45ef5391f8d111892118753e'
def ALERTMANAGER_IMAGE = 'prom/alertmanager:v0.34.1@sha256:e9733bafb1bdef9b00e25a21f8f99dc26a22224bf16641ad754d1649f4c3357a'
def SNMP_EXPORTER_IMAGE = 'prom/snmp-exporter:v0.30.1@sha256:e5fd5e8b43ace6c088fe9bf0b37b7fff0e04380bee352be7ec41b853a4dd5859'
def TRIVY_IMAGE = 'aquasec/trivy:0.74.0@sha256:62b1e65e8869bc4b4c6aa4fa2b21595256c7c2f6018a9d9ad61caf87187c1969'
def SHELLCHECK_IMAGE = 'koalaman/shellcheck-alpine:stable@sha256:c82fe42504fbc9fc68f15d36638e5ee2324ebb8b94e96a3c4e395bf361c49183'
def HADOLINT_IMAGE = 'hadolint/hadolint:latest-debian@sha256:9a3944b7fddcb947d1ffd90829ac1a6e5c30479223358f249d8b96c7d0019e27'
// ponytail: tag-pinned, not digest-pinned like the rest; resolve a digest when convenient.
def GITLEAKS_IMAGE = 'ghcr.io/gitleaks/gitleaks:v8.18.4'
// The host agent's build (agent/build.sh): Go with nfpm and go-winres for the
// Linux packages and the Windows exes, then Inno Setup under Wine for the
// Windows setup wizard. Tags, not digests: pin them once the first build is green.
def GO_IMAGE = 'golang:1.27-bookworm' // agent/go.mod says 1.27.3; raise this with it
def INNO_IMAGE = 'amake/innosetup:innosetup6'

// Containers run as the agent's uid, which has no home: caches and the
// virtualenv live in the workspace instead.
def PY_SETUP = '''
  python -m venv .venv-ci
  . .venv-ci/bin/activate
  pip install -q --require-hashes --no-deps -r backend/requirements.lock
  pip install -q -r backend/requirements-dev.txt
'''

// START_FROM: a stage runs when it is the chosen one or comes after it. No
// choice yet (the job's first build) is Lint: the lot. Coverage is not a
// place to start - it reads the totals Test writes - so it runs with Test.
def reached(String stage) {
  def order = ['Lint', 'Test', 'Images', 'Smoke', 'Deploy']
  order.indexOf(stage) >= order.indexOf(params.START_FROM ?: 'Lint')
}

// KEEP_GOING: a stage that fails marks itself and the build FAILURE and the
// run carries on to the next one, so one build shows every failure rather
// than the first. Deploy never runs on a failed build either way. Off, a
// failure stops the run as it always did.
def go(Closure body) {
  if (params.KEEP_GOING == false) { body(); return }
  catchError(buildResult: 'FAILURE', stageResult: 'FAILURE') { body() }
}

pipeline {
  agent any
  // Build with Parameters: start the run at any stage, and leave any stage
  // out of it. The defaults (Lint, nothing ticked) run everything, so Build
  // Now and a push are unchanged. Restart from Stage, on a finished build, is
  // the other way to start part-way. Deploy itself stays main's only.
  parameters {
    choice(name: 'START_FROM', choices: ['Lint', 'Test', 'Images', 'Smoke', 'Deploy'],
           description: 'Start the run at this stage; the ones before it are skipped (Deploy: main only)')
    booleanParam(name: 'SKIP_LINT', defaultValue: false, description: 'Skip Lint')
    booleanParam(name: 'SKIP_TEST', defaultValue: false, description: 'Skip Test, and Coverage with it (it reads the totals Test writes)')
    booleanParam(name: 'SKIP_COVERAGE', defaultValue: false, description: 'Skip Coverage')
    booleanParam(name: 'SKIP_IMAGES', defaultValue: false, description: 'Skip Images (build and scan)')
    booleanParam(name: 'SKIP_SMOKE', defaultValue: false, description: 'Skip Smoke')
    booleanParam(name: 'KEEP_GOING', defaultValue: true,
                 description: 'Run every stage even after one fails, so one build reports every failure; Deploy still needs a green build')
  }
  options {
    timeout(time: 60, unit: 'MINUTES')
    disableConcurrentBuilds(abortPrevious: true)
    timestamps()
  }
  environment {
    HOME = "${WORKSPACE}"
    npm_config_cache = "${WORKSPACE}/.npm"
    npm_config_fund = 'false'
    npm_config_audit = 'false'
    PIP_CACHE_DIR = "${WORKSPACE}/.cache/pip"
    PIP_DISABLE_PIP_VERSION_CHECK = '1'
    // The smoke stack publishes its ports on the host, not in the agent's container.
    SMOKE_HOST = 'host.docker.internal'
    // The production .env (running tag, ports, COMPOSE_FILE) between deploys.
    // Beside the job's workspaces, on the agent's own volume.
    UNIDASH_DEPLOY_DIR = "${WORKSPACE}/../unidash-deploy"
    // Where main deploys to (user@host), over SSH with the unidash-server-ssh credential.
    UNIDASH_SERVER = 'developer@192.168.0.57'
    // The dashboard's address, built into the agent (agent/build.sh) so the
    // installers it serves announce there with no flags given. The address,
    // not the name: the certificate names both (deploy/CERTIFICATE.md), and
    // the servers' resolver has no entry for the name.
    UNIDASH_API_URL = 'https://192.168.0.57'
  }

  stages {
    stage('Lint') {
      when { expression { reached('Lint') && !params.SKIP_LINT } }
      parallel {
        stage('frontend:lint') {
          agent { docker { image NODE_IMAGE; reuseNode true } }
          steps { script { go { sh 'mkdir -p reports && rm -f reports/eslint.xml && npm ci --prefer-offline && npm run lint -- -f checkstyle -o reports/eslint.xml' } } }
          post { always { recordIssues(tools: [esLint(pattern: 'reports/eslint.xml')], enabledForFailure: true, skipPublishingChecks: true) } }
        }
        stage('backend:lint') {
          agent { docker { image PYTHON_IMAGE; reuseNode true } }
          steps { script { go { sh PY_SETUP + 'mkdir -p reports && rm -f reports/ruff.sarif && ruff check . --output-format=sarif --output-file=reports/ruff.sarif' } } }
          post { always { recordIssues(tools: [sarif(id: 'ruff', name: 'Ruff', pattern: 'reports/ruff.sarif')], enabledForFailure: true, skipPublishingChecks: true) } }
        }
        stage('shellcheck') {
          agent { docker { image SHELLCHECK_IMAGE; reuseNode true } }
          // Only the repository's own scripts: the reused workspace also holds
          // the Agent stage's Go module cache (.cache/go), the CI virtualenvs
          // and npm's cache, whose scripts are not ours to lint (build 17
          // reported 54 findings from nfpm's and x/sys's test scripts).
          steps { script { go {
            sh '''mkdir -p reports && rm -f reports/shellcheck.xml
                  find . -name '*.sh' -not -path './node_modules/*' -not -path './.*' -not -path './agent/dist/*' -print0 \
                  | xargs -0 shellcheck -S warning -f checkstyle > reports/shellcheck.xml'''
          } } }
          post { always { recordIssues(tools: [checkStyle(id: 'shellcheck', name: 'ShellCheck', pattern: 'reports/shellcheck.xml')], enabledForFailure: true, skipPublishingChecks: true) } }
        }
        stage('hadolint') {
          agent { docker { image HADOLINT_IMAGE; reuseNode true } }
          steps { script { go {
            sh '''mkdir -p reports && rm -f reports/hadolint.sarif
                  hadolint --failure-threshold warning -f sarif deploy/compose/Dockerfile.api deploy/compose/Dockerfile.web > reports/hadolint.sarif'''
          } } }
          post { always { recordIssues(tools: [sarif(id: 'hadolint', name: 'Hadolint', pattern: 'reports/hadolint.sarif')], enabledForFailure: true, skipPublishingChecks: true) } }
        }
        stage('monitoring:config') {
          agent { docker { image PROMETHEUS_IMAGE; args '--entrypoint='; reuseNode true } }
          steps { script { go {
            sh '''promtool check config --syntax-only prometheus/prometheus.yml deploy/compose/prometheus.yml
                  promtool check rules prometheus/alert.rules.yml
                  cd prometheus && promtool test rules alert.rules.test.yml'''
          } } }
        }
        stage('monitoring:alertmanager') {
          agent { docker { image ALERTMANAGER_IMAGE; args '--entrypoint='; reuseNode true } }
          steps { script { go { sh 'amtool check-config prometheus/alertmanager.yml deploy/compose/alertmanager.yml' } } }
        }
        stage('monitoring:snmp') {
          agent { docker { image SNMP_EXPORTER_IMAGE; args '--entrypoint='; reuseNode true } }
          steps { script { go { sh '/bin/snmp_exporter --dry-run --config.file=deploy/compose/snmp.yml' } } }
        }
        stage('deps:pip-audit') {
          agent { docker { image PYTHON_IMAGE; reuseNode true } }
          // Both audits ask a registry over the internet; a read timeout
          // there (PyPI, build 6 of main) is not a finding, so each gets
          // three tries.
          steps { script { go { retry(3) {
            sh '''python -m venv .venv-audit && . .venv-audit/bin/activate
                  pip install -q pip-audit==2.9.0
                  pip-audit --strict --require-hashes --disable-pip -r backend/requirements.lock'''
          } } } }
        }
        stage('deps:npm-audit') {
          agent { docker { image NODE_IMAGE; reuseNode true } }
          steps { script { go { retry(3) { sh 'npm audit --omit=dev --audit-level=high' } } } }
        }
        stage('secrets') {
          agent { docker { image GITLEAKS_IMAGE; args '--entrypoint='; reuseNode true } }
          steps { script { go {
            sh '''mkdir -p reports && rm -f reports/gitleaks.sarif
                  gitleaks detect --source . --no-banner --redact --report-format sarif --report-path reports/gitleaks.sarif'''
          } } }
          post { always { recordIssues(tools: [sarif(id: 'gitleaks', name: 'Gitleaks', pattern: 'reports/gitleaks.sarif')], enabledForFailure: true, skipPublishingChecks: true) } }
        }
      }
    }

    stage('Test') {
      when { expression { reached('Test') && !params.SKIP_TEST } }
      parallel {
        stage('frontend:test') {
          agent { docker { image NODE_IMAGE; reuseNode true } }
          steps { script { go {
            // The total goes to coverage-totals/ for the Coverage stage, which holds it to its floor.
            sh '''mkdir -p coverage-totals reports && rm -f coverage-totals/frontend.txt reports/frontend-junit.xml
                  rc=0
                  node --test --experimental-test-coverage \
                    --test-reporter=spec --test-reporter-destination=stdout \
                    --test-reporter=junit --test-reporter-destination=reports/frontend-junit.xml \
                    --test-coverage-exclude='tests/**' --test-coverage-exclude=vite.config.js --test-coverage-exclude='scripts/**' \
                    --test-coverage-exclude='**/*.css' 'tests/*.test.js' > frontend-test.log 2>&1 || rc=$?
                  cat frontend-test.log
                  awk -F'|' '/ all files / { gsub(/ /, "", $2); print $2 }' frontend-test.log > coverage-totals/frontend.txt
                  exit $rc'''
          } } }
          post { always { junit allowEmptyResults: true, testResults: 'reports/frontend-junit.xml' } }
        }
        stage('backend:test') {
          steps {
            script { go {
              // The pull first, with retries: a DNS blip on the Docker host
              // (build 16) failed the whole suite before a test had run.
              retry(3) { sh "docker pull ${POSTGRES_IMAGE}" }
              // A throwaway Postgres per build; _env.py refuses any database not named *_test.
              docker.image(POSTGRES_IMAGE).withRun('-e POSTGRES_DB=unidash_test -e POSTGRES_USER=unidash -e POSTGRES_PASSWORD=unidash') { pg ->
                sh "until docker exec ${pg.id} pg_isready -U unidash -d unidash_test; do sleep 1; done"
                docker.image(PYTHON_IMAGE).inside("--link ${pg.id}:postgres -e UNIDASH_TEST_DATABASE_URL=postgresql://unidash:unidash@postgres:5432/unidash_test") {
                  sh PY_SETUP + '''
                    cd backend
                    rm -rf test-reports ../reports/backend-coverage.xml  # the workspace is reused: an old run's reports would be counted again
                    python -m coverage run --source=app,../deploy --omit='*/smoke_probe.py' -m xmlrunner discover -s tests -t . -o test-reports
                    python -m coverage report -m --sort=miss --include='app/*'
                    python -m coverage report -m --sort=miss --include='../deploy/*'
                    mkdir -p ../coverage-totals
                    python -m coverage report --include='app/*' --format=total --precision=2 > ../coverage-totals/api.txt
                    python -m coverage report --include='../deploy/*' --format=total --precision=2 > ../coverage-totals/deploy.txt
                    mkdir -p ../reports && python -m coverage xml -o ../reports/backend-coverage.xml
                  '''
                }
              }
            } }
          }
          post {
            always {
              junit allowEmptyResults: true, testResults: 'backend/test-reports/*.xml'
              recordCoverage(tools: [[parser: 'COBERTURA', pattern: 'reports/backend-coverage.xml']],
                             id: 'coverage', name: 'Backend coverage', sourceCodeRetention: 'LAST_BUILD',
                             skipPublishingChecks: true)
            }
          }
        }
        stage('frontend:build') {
          agent { docker { image NODE_IMAGE; reuseNode true } }
          steps { script { go { sh 'npm run build && npm run size && npm run csp' } } }
        }
      }
    }

    // Each area's line coverage against coverage-floors.json: under its floor
    // fails the build; above it, the log gives the command that raises the
    // floor, up to the target (tools/coverage_floor.py).
    stage('Coverage') {
      when {
        beforeAgent true
        expression { reached('Test') && !params.SKIP_TEST && !params.SKIP_COVERAGE }
      }
      agent { docker { image PYTHON_IMAGE; reuseNode true } }
      steps { script { go { sh 'python tools/coverage_floor.py check' } } }
    }

    // The host agent, from agent/ at this commit, into agent/dist: the API
    // image carries it (Dockerfile.api) and UniDash offers it to every agent
    // asked to update. Every build, whatever START_FROM says - a Deploy-only
    // run builds the images too, and an image without it offers no update.
    // The manifest is signed with the unidash-agent-signing-key file
    // credential (the private half of agent/update-key.pem); it is never
    // copied anywhere but this step's workspace.
    stage('Agent') {
      environment {
        GOPATH = "${WORKSPACE}/.cache/go"
        GOCACHE = "${WORKSPACE}/.cache/go-build"
        GOFLAGS = '-buildvcs=false'
        // The official image pins its own toolchain (GOTOOLCHAIN=local), so a
        // go.mod newer than the image failed build 19; auto lets go fetch the
        // version go.mod names, into the cache above.
        GOTOOLCHAIN = 'auto'
      }
      steps {
        script { go {
          docker.image(GO_IMAGE).inside {
            sh '''go install github.com/goreleaser/nfpm/v2/cmd/nfpm@v2.43.0
                  go install github.com/tc-hib/go-winres@v0.3.3
                  PATH="$GOPATH/bin:$PATH" agent/build.sh "" binaries'''
          }
          docker.image(INNO_IMAGE).inside('--entrypoint=') {
            // Jenkins runs the container as root; the image's wine prefix
            // belongs to its own user and wine refuses one it does not own.
            // A plain copy is root's, and 66 MB.
            sh '''cp -r /home/xclient/.wine /tmp/wine
                  WINEPREFIX=/tmp/wine ISCC=iscc agent/build.sh "" wizards'''
          }
          // Signed in the Go image: the Inno Setup one has no openssl.
          withCredentials([file(credentialsId: 'unidash-agent-signing-key', variable: 'UNIDASH_UPDATE_SIGNING_KEY')]) {
            docker.image(GO_IMAGE).inside {
              sh 'agent/build.sh "" manifest'
            }
          }
        } }
      }
    }

    stage('Images') {
      when { expression { reached('Images') && !params.SKIP_IMAGES } }
      steps {
        script { go {
          sh 'mkdir -p reports && rm -f reports/trivy-*.sarif'
          for (img in ['api', 'web']) {
            sh "docker build -f deploy/compose/Dockerfile.${img} -t unidash-${img}:ci-${env.BUILD_NUMBER} " +
               "--build-arg UNIDASH_VERSION=ci-${env.GIT_COMMIT?.take(8)} --build-arg UNIDASH_REVISION=${env.GIT_COMMIT} ."
            sh "docker save unidash-${img}:ci-${env.BUILD_NUMBER} -o image-${img}.tar"
            docker.image(TRIVY_IMAGE).inside("--entrypoint= -e TRIVY_CACHE_DIR=${env.WORKSPACE}/.trivycache") {
              sh "trivy image --input image-${img}.tar --severity HIGH,CRITICAL --exit-code 0 --no-progress --format sarif -o reports/trivy-${img}.sarif"
              sh "trivy image --input image-${img}.tar --severity CRITICAL --ignore-unfixed --exit-code 1 --no-progress"
            }
          }
        } }
      }
      post {
        always {
          recordIssues(tools: [sarif(id: 'trivy', name: 'Trivy', pattern: 'reports/trivy-*.sarif')],
                       enabledForFailure: true, skipPublishingChecks: true)
          sh "rm -f image-*.tar; docker rmi unidash-api:ci-${env.BUILD_NUMBER} unidash-web:ci-${env.BUILD_NUMBER} || true"
        }
      }
    }

    // Brings the whole stack up on this agent, uses it, and tears it down
    // (deploy/compose/smoke.sh). Only for the branches that get deployed.
    stage('Smoke') {
      when {
        branch 'main'
        expression { reached('Smoke') && !params.SKIP_SMOKE }
      }
      steps { script { go { sh 'sh deploy/compose/smoke.sh' } } }
    }

    // The production stack (project unidash-prod) on the UniDash server,
    // reached by pointing Docker at it over SSH (DOCKER_HOST): the build runs
    // there and the images stay there for a rollback. Starts from the kept
    // .env, names the build, builds, runs settings-init alone (on a new volume
    // `up` fails before it has made the settings subpaths), then `up --wait`,
    // which fails unless every service is healthy. On failure it puts the
    // previous tag back (the kept .env's, else the running API's) and the
    // build fails; the kept .env is only replaced on success. A rollback
    // cannot undo a schema migration.
    stage('Deploy') {
      when {
        branch 'main'
        // A failed stage earlier in a KEEP_GOING run leaves the build FAILURE:
        // everything else ran for the report, nothing of it reaches the server.
        expression { currentBuild.currentResult == 'SUCCESS' }
      }
      // The images are built here and shipped over SSH (docker save | docker
      // load): the server needs no internet of its own, which is what stopped
      // build 5 of main. Only the compose commands run against the server.
      steps {
        withCredentials([sshUserPrivateKey(credentialsId: 'unidash-server-ssh', keyFileVariable: 'SSH_KEY')]) {
          sh '''
            remote() { DOCKER_HOST="ssh://$UNIDASH_SERVER" "$@"; }
            # ssh reads the account's real home, not $HOME (the workspace here).
            ssh_dir="$(getent passwd "$(id -u)" | cut -d: -f6)/.ssh"
            mkdir -p "$ssh_dir" "$UNIDASH_DEPLOY_DIR"
            {
              echo 'Host *'
              echo "  IdentityFile $SSH_KEY"
              echo '  IdentitiesOnly yes'
              echo '  StrictHostKeyChecking accept-new'
              echo "  UserKnownHostsFile $UNIDASH_DEPLOY_DIR/known_hosts"
            } > "$ssh_dir/config"
            chmod 600 "$ssh_dir/config"
            if [ -f "$UNIDASH_DEPLOY_DIR/.env" ]; then cp "$UNIDASH_DEPLOY_DIR/.env" .env; fi
            previous=$(sed -n 's/^UNIDASH_VERSION=//p' .env 2>/dev/null || true)
            if [ -z "$previous" ]; then
              previous=$(remote docker inspect unidash-prod-api-1 --format '{{.Config.Image}}' 2>/dev/null | sed -n 's/^unidash-api://p' || true)
            fi
            # As tools/release.py --write-env does: <UTC date>-<short sha>, other lines kept.
            setenv() { grep -v -e '^UNIDASH_VERSION=' -e '^UNIDASH_REVISION=' .env > .env.new 2>/dev/null || true
                       echo "UNIDASH_VERSION=$1" >> .env.new; echo "UNIDASH_REVISION=$2" >> .env.new; mv .env.new .env; }
            setenv "$(date -u +%Y.%m.%d)-$(git rev-parse --short=7 HEAD)" "$(git rev-parse HEAD)"
            ship() { docker compose build && docker save $(docker compose config --images | sort -u) | remote docker load; }
            if ship && remote docker compose run --rm settings-init && remote docker compose up -d --no-build --wait; then
              cp .env "$UNIDASH_DEPLOY_DIR/.env"
              echo "deployed $(sed -n 's/^UNIDASH_VERSION=//p' .env)"
            else
              echo "FAILED, back on ${previous:-nothing (first deploy)}"
              # As release.py --rollback --apply: the old tag's images are still on the server.
              if [ -n "$previous" ]; then
                setenv "$previous" "$(remote docker image inspect "unidash-api:$previous" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
                remote docker compose up -d --no-build --wait
              fi
              exit 1
            fi
          '''
        }
      }
      post { always { sh 'rm -f "$(getent passwd "$(id -u)" | cut -d: -f6)/.ssh/config"' } }
    }
  }

  // Names each build after its commit and says which part of the pipeline it
  // ran, for Latest builds on the dashboard and the build pages.
  post {
    always {
      script {
        currentBuild.displayName = "#${env.BUILD_NUMBER} ${env.GIT_COMMIT?.take(8) ?: ''}"
        def skipped = ['LINT', 'TEST', 'COVERAGE', 'IMAGES', 'SMOKE'].findAll { params["SKIP_${it}"] }
        currentBuild.description = "from ${params.START_FROM ?: 'Lint'}" +
          (skipped ? ", skipped ${skipped.collect { it.toLowerCase() }.join(', ')}" : '') +
          (params.KEEP_GOING == false ? ', stop at the first failure' : '')
      }
    }
  }
}
