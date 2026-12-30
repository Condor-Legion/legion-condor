#!/usr/bin/env sh
set -eu

REPO_DIR="${REPO_DIR:-/repo}"
NO_BUILD=0

if [ "${1:-}" = "--no-build" ]; then
  NO_BUILD=1
  shift
fi

compose_up_with_build() {
  # Fallback compatible para entornos sin buildx.
  docker compose up -d --build "$@"
}

compose_up_without_build() {
  docker compose up -d "$@"
}

bake_build_services() {
  # bake puede tomar servicios definidos en docker-compose.yml como targets.
  # Ej: api, bot, web, deploy-listener.
  docker buildx bake -f docker-compose.yml "$@"
}

# El listener ejecuta este script: si se recreara a si mismo, cortaria el deploy
# a la mitad. Se actualiza al final, desde un contenedor auxiliar.
# Si su configuracion y su imagen no cambiaron, no hace nada.
update_listener() {
  if [ "$REPO_DIR" = "/repo" ]; then
    echo "REPO_PATH no esta definido: deploy-listener no se actualiza solo." >&2
    return 0
  fi
  docker run -d --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$REPO_DIR:$REPO_DIR" \
    -w "$REPO_DIR" \
    --entrypoint sh \
    legion-condor-deploy-listener \
    -c 'sleep 5; docker compose up -d --no-deps --no-build deploy-listener' >/dev/null
  echo "deploy.sh: actualizacion de deploy-listener programada"
}

cd "$REPO_DIR"

if command -v git >/dev/null 2>&1; then
  current_branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ -z "$current_branch" ] || [ "$current_branch" = "HEAD" ]; then
    echo "No se pudo determinar la rama actual para deploy." >&2
    exit 1
  fi

  if ! git pull --ff-only; then
    echo "deploy.sh: git pull fallo; intentando recuperacion de refs remotas..." >&2

    git remote prune origin || true
    git fetch origin --prune || true
    git update-ref -d "refs/remotes/origin/$current_branch" || true

    git fetch origin "$current_branch"
    git merge --ff-only "origin/$current_branch"
  fi
else
  echo "git no esta disponible en el entorno" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  echo "No se pasaron servicios para desplegar; no hago nada."
  exit 0
fi

dedup_services=""
for svc in "$@"; do
  case "$svc" in
    bot|api|web|deploy-listener|all) ;;
    *)
      echo "Servicio invalido: $svc (esperado: bot|api|web|deploy-listener|all)" >&2
      exit 2
      ;;
  esac
  echo "$dedup_services" | grep -qx "$svc" 2>/dev/null || dedup_services="${dedup_services}${dedup_services:+
}${svc}"
done

echo "deploy.sh: servicios a desplegar:"
echo "$dedup_services"

if echo "$dedup_services" | grep -qx "all" 2>/dev/null; then
  other_services="$(docker compose config --services | grep -vx deploy-listener)"
  if [ "$NO_BUILD" -eq 1 ]; then
    compose_up_without_build --no-build $other_services
  elif docker buildx version >/dev/null 2>&1; then
    bake_build_services api bot web deploy-listener
    docker compose up -d --no-build $other_services
  else
    docker compose build deploy-listener
    compose_up_with_build $other_services
  fi
  update_listener
  echo "deploy.sh: despliegue completado para: all"
  exit 0
fi

# deploy-listener se construye con los demas, pero se levanta aparte
listener=0
if echo "$dedup_services" | grep -qx "deploy-listener"; then
  listener=1
fi

services_args=""
while IFS= read -r svc; do
  [ -n "$svc" ] || continue
  [ "$svc" != "deploy-listener" ] || continue
  services_args="${services_args}${services_args:+ }${svc}"
done <<EOF
$dedup_services
EOF

# Sin servicios, "docker compose up" levantaria todo: por eso se chequea services_args
if [ "$NO_BUILD" -eq 1 ]; then
  [ -z "$services_args" ] || compose_up_without_build $services_args
else
  build_targets=""
  while IFS= read -r svc; do
    [ -n "$svc" ] || continue
    case "$svc" in
      bot|api|web|deploy-listener)
        build_targets="${build_targets}${build_targets:+ }${svc}"
        ;;
    esac
  done <<EOF
$dedup_services
EOF

  if [ -n "$build_targets" ] && docker buildx version >/dev/null 2>&1; then
    # Build desacoplado + up sin build reduce tiempo y evita rebuild innecesario.
    bake_build_services $build_targets
    [ -z "$services_args" ] || docker compose up -d --no-build $services_args
  else
    [ "$listener" -eq 0 ] || docker compose build deploy-listener
    [ -z "$services_args" ] || compose_up_with_build $services_args
  fi
fi

if [ "$listener" -eq 1 ]; then
  update_listener
fi

echo "deploy.sh: despliegue completado para servicios:"
echo "$dedup_services"
