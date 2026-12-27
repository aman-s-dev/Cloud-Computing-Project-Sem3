module.exports = {
  physicalHosts: 4,
  coresPerHost: 16,
  ramPerHostGB: 32,
  cpuOvercommit: 1.5,
  vcpuPerHost: 24,
  defaultPlacementPolicy: "best-fit",
  vcpuRatePerHour: 3,
  ramGbRatePerHour: 0.5,
  images: [
    { id: "ubuntu-24-04", name: "Ubuntu 24.04 LTS" },
    { id: "debian-12", name: "Debian 12" },
    { id: "alpine-linux", name: "Alpine Linux" },
    { id: "windows-server-core", name: "Windows Server Core" }
  ]
};