#!/bin/sh
# Debian indexes available by 2026-12-19 00:00 UTC. Refresh the timestamp and all
# three signed InRelease hashes together when rolling the base images forward.
set -eu
grep -qx 'VERSION_CODENAME=trixie' /etc/os-release
test -s /usr/share/keyrings/debian-archive-keyring.pgp

# APT still verifies Debian signatures. An immutable snapshot can outlive the
# mirrors' expiry, so also bind every update to the exact signed indexes.
snapshot=20261219T000000Z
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
01c6b6a0da7f5355a4a928cd15abd0da9c64c4bb45915ebf5cc991a14963582e  /var/lib/apt/lists/snapshot.debian.org_archive_debian_${snapshot}_dists_trixie-updates_InRelease
67719dfef06a0cc2781ceffc03c644a4c6ab500ffb1c231f879bc2bab24e4a5c  /var/lib/apt/lists/snapshot.debian.org_archive_debian-security_${snapshot}_dists_trixie-security_InRelease
EOF
cat > /etc/apt/apt.conf.d/81docslurp-snapshot <<'EOF'
APT::Update::Error-Mode "any";
APT::Update::Post-Invoke-Success { "sha256sum -c /etc/apt/docslurp-snapshot.sha256"; };
Acquire::Retries "5";
EOF
