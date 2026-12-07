#!/usr/bin/env bash
# Deploys the Demo Bank TWD-TD demo to Cloud Run behind IAP.
# Read docs/GCP-DEPLOYMENT.md first. Idempotent: safe to re-run for updates.
#
# Required:  PROJECT_ID
# Optional:  REGION (asia-east1), SERVICE (twdtd-demo), REPO (twdtd), IAP_MEMBERS
#            (comma-separated, e.g. "user:a@example.com,group:team@example.com")
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
REGION="${REGION:-asia-east1}"
SERVICE="${SERVICE:-twdtd-demo}"
REPO="${REPO:-twdtd}"
SA_NAME="${SA_NAME:-twdtd-demo-run}"
TAG="${TAG:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/${SERVICE}:${TAG}"
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT_ID" >/dev/null
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')

echo "==> 1/7 Enabling APIs"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com \
  secretmanager.googleapis.com iap.googleapis.com containerscanning.googleapis.com logging.googleapis.com

echo "==> 2/7 Artifact Registry repository"
gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 || \
  gcloud artifacts repositories create "$REPO" --repository-format=docker --location="$REGION" \
    --description="Demo Bank TWD-TD images"

echo "==> 3/7 Runtime service account (no project roles)"
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$SA_NAME" --display-name="TWD-TD demo Cloud Run runtime"

echo "==> 4/7 Secrets (generated once, never printed)"
gen_hex32() { openssl rand -hex 32 | tr -d '\n'; }
gen_key() { printf '0x%s' "$(gen_hex32)"; }
ensure_secret() {
  local name=$1 generator=$2
  if ! gcloud secrets describe "$name" >/dev/null 2>&1; then
    "$generator" | gcloud secrets create "$name" --replication-policy=user-managed --locations="$REGION" --data-file=-
  fi
  gcloud secrets add-iam-policy-binding "$name" --member="serviceAccount:$SA" \
    --role=roles/secretmanager.secretAccessor >/dev/null
}
ensure_secret twdtd-otp-seed gen_hex32
# Demo-only signing key. Production uses a Cloud KMS HSM secp256k1 key (see guide, section 9).
ensure_secret twdtd-demo-signer-key gen_key

echo "==> 5/7 Building image with Cloud Build: $IMAGE"
gcloud builds submit --region="$REGION" --tag "$IMAGE" .

echo "==> 6/7 Deploying Cloud Run (IAP, no public access, single instance)"
gcloud run deploy "$SERVICE" \
  --region="$REGION" --image="$IMAGE" --service-account="$SA" \
  --no-allow-unauthenticated --iap \
  --min-instances=1 --max-instances=1 --concurrency=80 \
  --cpu=1 --memory=512Mi --no-cpu-throttling --timeout=60s \
  --set-env-vars="DEMO_MODE=true,COOKIE_SECURE=true,TRUST_PROXY_HOPS=1" \
  --set-secrets="OTP_SEED=twdtd-otp-seed:latest,BANK_SIGNER_KEY=twdtd-demo-signer-key:latest"

gcloud run services add-iam-policy-binding "$SERVICE" --region="$REGION" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-iap.iam.gserviceaccount.com" \
  --role=roles/run.invoker >/dev/null

echo "==> 7/7 IAP access"
IFS=',' read -ra MEMBERS <<< "${IAP_MEMBERS:-}"
for m in "${MEMBERS[@]}"; do
  [ -n "$m" ] || continue
  gcloud iap web add-iam-policy-binding --member="$m" --role=roles/iap.httpsResourceAccessor \
    --region="$REGION" --resource-type=cloud-run --service="$SERVICE" >/dev/null
  echo "    granted $m"
done

URL=$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')
echo
echo "Deployed: $URL  (sign in with an IAP-authorized Google account, then use the demo staff list)"
