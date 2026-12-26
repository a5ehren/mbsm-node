export interface WireGuardSettings {
  publicIp: string;
  publicIface: string;
  wgInterface: string;
  homeIp: string;
}

export interface WireGuardServerEntry {
  name: string;
  gamePort: number;
  udpStart: number;
  transport: "nethernet" | "raknet";
}

function ruleParts(
  settings: WireGuardSettings,
  protocol: "tcp" | "udp",
  port: string,
): { up: string[]; down: string[] } {
  const destinationPort = port.includes(":") ? port.replace(":", "-") : port;
  const destination = `${settings.homeIp}:${destinationPort}`;
  const dnatAdd = `iptables -t nat -A PREROUTING -i ${settings.publicIface} -p ${protocol} --dport ${port} -j DNAT --to-destination ${destination}`;
  const dnatDelete = dnatAdd.replace(" -A PREROUTING ", " -D PREROUTING ");
  const masqueradeAdd = `iptables -t nat -A POSTROUTING -o ${settings.wgInterface} -p ${protocol} --dport ${port} -j MASQUERADE`;
  const masqueradeDelete = masqueradeAdd.replace(" -A POSTROUTING ", " -D POSTROUTING ");
  const forwardAdd = `iptables -A FORWARD -i ${settings.publicIface} -o ${settings.wgInterface} -p ${protocol} --dport ${port} -j ACCEPT`;
  const forwardDelete = forwardAdd.replace(" -A FORWARD ", " -D FORWARD ");
  return {
    up: [dnatAdd, masqueradeAdd, forwardAdd],
    down: [dnatDelete, masqueradeDelete, forwardDelete],
  };
}

export function generateWireGuardConfigs(
  settings: WireGuardSettings,
  servers: WireGuardServerEntry[],
): { vpsConfig: string; homeConfig: string } {
  const postUp: string[] = [];
  const postDown: string[] = [];
  for (const server of servers) {
    for (const protocol of ["tcp", "udp"] as const) {
      const gameRules = ruleParts(settings, protocol, String(server.gamePort));
      postUp.push(...gameRules.up);
      postDown.push(...gameRules.down);
    }
    if (server.transport === "nethernet") {
      const blockRules = ruleParts(settings, "udp", `${server.udpStart}:${server.udpStart + 15}`);
      postUp.push(...blockRules.up);
      postDown.push(...blockRules.down);
    }
  }
  const vpsConfig = [
    "[Interface]",
    "PrivateKey = <VPS_PRIVATE_KEY>",
    "Address = 10.8.0.1/24",
    "ListenPort = 51820",
    ...postUp.map((rule) => `PostUp = ${rule}`),
    ...postDown.map((rule) => `PostDown = ${rule}`),
    "",
    "[Peer]",
    "PublicKey = <HOME_PUBLIC_KEY>",
    `AllowedIPs = ${settings.homeIp}/32`,
    "",
  ].join("\n");
  const homeConfig = [
    "[Interface]",
    "PrivateKey = <HOME_PRIVATE_KEY>",
    `Address = ${settings.homeIp}/32`,
    "",
    "[Peer]",
    "PublicKey = <VPS_PUBLIC_KEY>",
    `Endpoint = ${settings.publicIp || "<VPS_PUBLIC_IP>"}:51820`,
    "AllowedIPs = 10.8.0.0/24",
    "PersistentKeepalive = 25",
    "",
  ].join("\n");
  return { vpsConfig, homeConfig };
}
