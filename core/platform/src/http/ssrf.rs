//! Shared IPv4 and IPv6 SSRF address classification covering private, loopback, link-local,
//! CGNAT, cloud metadata, documentation, multicast, reserved, and IPv6 transition prefixes
//! (IPv4-mapped, IPv4-compatible, RFC 2765, RFC 6052/8215 NAT64, 6to4, and Teredo).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const ALIBABA_IMDS_V4: Ipv4Addr = Ipv4Addr::new(100, 100, 100, 200);
const AZURE_WIRESERVER_V4: Ipv4Addr = Ipv4Addr::new(168, 63, 129, 16);
const AWS_IMDS_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

/// Returns `true` when `ip` is private, loopback, link-local, CGNAT, cloud-metadata, multicast,
/// documentation, unspecified, reserved, or an IPv6 transition address embedding a blocked IPv4.
pub fn is_blocked_ssrf_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_public_ipv4(v4),
        IpAddr::V6(v6) => {
            if v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_unicast_link_local()
                || v6.is_unique_local()
                || v6.is_multicast()
                || v6 == AWS_IMDS_V6
                || is_ipv6_documentation(v6)
            {
                return true;
            }
            is_blocked_ipv6_transition(v6, is_blocked_public_ipv4)
        }
    }
}

/// Returns `true` when `ip` is link-local, unspecified, cloud-metadata, or an IPv6 transition
/// address embedding one, while keeping loopback and RFC 1918/ULA LAN addresses allowed for local
/// inference servers.
pub fn is_blocked_ssrf_ip_allowing_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_local_friendly_ipv4(v4),
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_unicast_link_local() || v6 == AWS_IMDS_V6 {
                return true;
            }
            is_blocked_ipv6_transition(v6, is_blocked_local_friendly_ipv4)
        }
    }
}

/// Evaluates whether an IPv4 address belongs to any non-public or SSRF-sensitive range.
fn is_blocked_public_ipv4(v4: Ipv4Addr) -> bool {
    let [a, b, c, _] = v4.octets();
    let is_cgnat = a == 100 && (64..=127).contains(&b);
    let is_ietf_protocol = a == 192 && b == 0 && c == 0;
    let is_benchmarking = a == 198 && (b == 18 || b == 19);
    let is_reserved_or_broadcast = a >= 240;
    a == 0
        || v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_multicast()
        || v4.is_documentation()
        || v4 == AZURE_WIRESERVER_V4
        || is_cgnat
        || is_ietf_protocol
        || is_benchmarking
        || is_reserved_or_broadcast
}

/// Evaluates whether an IPv4 address is unspecified, link-local, or a cloud metadata endpoint.
fn is_blocked_local_friendly_ipv4(v4: Ipv4Addr) -> bool {
    v4.octets()[0] == 0 || v4.is_link_local() || v4 == ALIBABA_IMDS_V4 || v4 == AZURE_WIRESERVER_V4
}

/// Returns whether `v6` falls inside the RFC 3849 IPv6 documentation prefix (`2001:db8::/32`).
fn is_ipv6_documentation(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    segs[0] == 0x2001 && segs[1] == 0x0db8
}

/// Evaluates IPv4-embedding IPv6 transition prefixes (mapped, compat, RFC 2765, NAT64, 6to4, Teredo)
/// against `is_blocked_v4`.
fn is_blocked_ipv6_transition(v6: Ipv6Addr, is_blocked_v4: fn(Ipv4Addr) -> bool) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_blocked_v4(mapped);
    }
    if !v6.is_loopback()
        && let Some(compat) = v6.to_ipv4()
    {
        return is_blocked_v4(compat);
    }
    let segs = v6.segments();
    // RFC 2765 IPv4-translated prefix (`::ffff:0:0:0/96`).
    if segs[0..4] == [0, 0, 0, 0] && segs[4] == 0xffff && segs[5] == 0 {
        let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
        return is_blocked_v4(embedded);
    }
    // RFC 6052 well-known NAT64 prefix (`64:ff9b::/96`).
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0] {
        let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
        return is_blocked_v4(embedded);
    }
    // RFC 8215 local-use NAT64 prefix (`64:ff9b:1::/48`).
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001 {
        return true;
    }
    // 6to4 (`2002::/16`) embeds IPv4 in segments 1..=2.
    if segs[0] == 0x2002 {
        let embedded = Ipv4Addr::from(((segs[1] as u32) << 16) | (segs[2] as u32));
        return is_blocked_v4(embedded);
    }
    // Teredo (`2001:0000::/32`) embeds server IPv4 in 2..=3 and inverted client IPv4 in 6..=7.
    if segs[0] == 0x2001 && segs[1] == 0x0000 {
        let server = Ipv4Addr::from(((segs[2] as u32) << 16) | (segs[3] as u32));
        let client = Ipv4Addr::from(!(((segs[6] as u32) << 16) | (segs[7] as u32)));
        return is_blocked_v4(server) || is_blocked_v4(client);
    }
    false
}
