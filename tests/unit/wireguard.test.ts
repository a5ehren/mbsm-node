import { describe, expect, it } from "vite-plus/test";
import { generateWireGuardConfigs } from "../../src/server/bedrock/wireguard.ts";

describe("WireGuard config generation", () => {
  it("generates forwarding rules for multiple servers and the home peer config", () => {
    const configs = generateWireGuardConfigs(
      {
        publicIp: "203.0.113.20",
        publicIface: "eth0",
        wgInterface: "wg0",
        homeIp: "10.8.0.2",
      },
      [
        { name: "one", gamePort: 19132, udpStart: 20000, transport: "nethernet" },
        { name: "two", gamePort: 19142, udpStart: 20016, transport: "raknet" },
      ],
    );
    expect(configs.vpsConfig).toContain("ListenPort = 51820");
    expect(configs.vpsConfig).toContain(
      "PostUp = iptables -t nat -A PREROUTING -i eth0 -p tcp --dport 19132 -j DNAT --to-destination 10.8.0.2:19132",
    );
    expect(configs.vpsConfig).toContain(
      "PostUp = iptables -t nat -A PREROUTING -i eth0 -p udp --dport 20000:20015 -j DNAT --to-destination 10.8.0.2:20000-20015",
    );
    expect(configs.vpsConfig).toContain(
      "PostUp = iptables -t nat -A POSTROUTING -o wg0 -p udp --dport 19132 -j MASQUERADE",
    );
    expect(configs.vpsConfig).toContain(
      "PostUp = iptables -A FORWARD -i eth0 -o wg0 -p tcp --dport 19142 -j ACCEPT",
    );
    expect(configs.vpsConfig).toContain("PostDown = iptables -t nat -D PREROUTING");
    expect(configs.vpsConfig).toContain("AllowedIPs = 10.8.0.2/32");
    expect(configs.vpsConfig).not.toContain("20016:20031");
    expect(configs.homeConfig).toContain("Address = 10.8.0.2/32");
    expect(configs.homeConfig).toContain("Endpoint = 203.0.113.20:51820");
    expect(configs.homeConfig).toContain("PersistentKeepalive = 25");
  });

  it("uses a placeholder endpoint when publicIp is unset", () => {
    const configs = generateWireGuardConfigs(
      { publicIp: "", publicIface: "eth0", wgInterface: "wg0", homeIp: "10.8.0.2" },
      [],
    );
    expect(configs.homeConfig).toContain("Endpoint = <VPS_PUBLIC_IP>:51820");
    expect(configs.homeConfig).not.toContain("Endpoint = :51820");
  });
});
