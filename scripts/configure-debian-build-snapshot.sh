#!/bin/sh
# Debian indexes available by 2026-12-01 12:00 UTC. Refresh the timestamp and all
# three signed InRelease hashes together when rolling the base images forward.
set -eu
grep -qx 'VERSION_CODENAME=trixie' /etc/os-release
test -s /usr/share/keyrings/debian-archive-keyring.pgp

# APT still verifies Debian signatures. An immutable snapshot can outlive the
# mirrors' expiry, so also bind every update to the exact signed indexes.
snapshot=20261201T120000Z
cat > /etc/apt/sources.list.d/debian.sources <<EOF
Types: deb
URIs: http://snapshot.debian.org/archive/debian/$snapshot/
Suites: trixie trixie-updates
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp
Check-Valid-Until: no

Types: deb
URIs: http://snapshot.debian.org/archive/debian-security/$snapshot/
Suites: trixie-security
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp
Check-Valid-Until: no
EOF
cat > /etc/apt/docslurp-snapshot.sha256 <<EOF
bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870  /var/lib/apt/lists/snapshot.debian.org_archive_debian_${snapshot}_dists_trixie_InRelease
f42116d3b62118a4c27a999b29b9a13f7a01d99e2877a46fcf42ea2a29546382  /var/lib/apt/lists/snapshot.debian.org_archive_debian_${snapshot}_dists_trixie-updates_InRelease
55c0a971d1b9fabf2752ed1436456f9492061740e5e613c58299299cf25ee5c3  /var/lib/apt/lists/snapshot.debian.org_archive_debian-security_${snapshot}_dists_trixie-security_InRelease
EOF
cat > /etc/apt/apt.conf.d/81docslurp-snapshot <<'EOF'
APT::Update::Error-Mode "any";
APT::Update::Post-Invoke-Success { "sha256sum -c /etc/apt/docslurp-snapshot.sha256"; };
Acquire::Retries "5";
EOF
