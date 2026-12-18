//! Local LAN IPv4 address discovery and socket destination resolution for `str0m` ICE candidates.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

fn is_rfc1918_private(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// Discovers usable local IPv4 addresses for WebRTC ICE host candidates.
///
/// Prefers RFC1918 private LAN addresses (Wi-Fi / Ethernet) first, excludes link-local,
/// unspecified, multicast, and broadcast addresses, and includes `127.0.0.1` when
/// `include_loopback` is true or when no non-loopback LAN IPv4 interface is active.
pub(crate) fn discover_local_ipv4s(include_loopback: bool) -> Vec<Ipv4Addr> {
    let mut lan_private = Vec::new();
    let mut lan_other = Vec::new();

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let IpAddr::V4(v4) = iface.ip() else {
                continue;
            };
            if v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
            {
                continue;
            }
            if is_rfc1918_private(v4) {
                if !lan_private.contains(&v4) {
                    lan_private.push(v4);
                }
            } else if !lan_other.contains(&v4) {
                lan_other.push(v4);
            }
        }
    }

    let mut result = lan_private;
    result.extend(lan_other);

    if include_loopback || result.is_empty() {
        if !result.contains(&Ipv4Addr::LOCALHOST) {
            result.push(Ipv4Addr::LOCALHOST);
        }
    }

    result
}

/// Resolves which registered local ICE host candidate address corresponds to a UDP
/// datagram received on a wildcard `0.0.0.0:port` socket from `source`.
pub(crate) fn select_destination_for_source(
    source: SocketAddr,
    local_addrs: &[SocketAddr],
) -> SocketAddr {
    if local_addrs.is_empty() {
        return source;
    }
    if source.ip().is_loopback() {
        if let Some(&addr) = local_addrs.iter().find(|a| a.ip().is_loopback()) {
            return addr;
        }
    }
    if let IpAddr::V4(src_v4) = source.ip() {
        let src_oct = src_v4.octets();
        // Exact /24 subnet match first (standard home/office LAN).
        if let Some(&addr) = local_addrs.iter().find(|a| match a.ip() {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                o[0] == src_oct[0] && o[1] == src_oct[1] && o[2] == src_oct[2]
            }
            IpAddr::V6(_) => false,
        }) {
            return addr;
        }
        // Fallback /16 subnet match.
        if let Some(&addr) = local_addrs.iter().find(|a| match a.ip() {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                o[0] == src_oct[0] && o[1] == src_oct[1]
            }
            IpAddr::V6(_) => false,
        }) {
            return addr;
        }
    }
    local_addrs
        .iter()
        .copied()
        .find(|a| !a.ip().is_loopback())
        .unwrap_or(local_addrs[0])
}
