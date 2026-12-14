# Simulated two-host ingress (`core` + `core-b`).
#
# Production uses nginx/Cloudflare with sticky sessions keyed on IP or an LB cookie.
# In the sim, `$remote_addr` is the same Docker gateway for every request from the
# host, so IP hash alone piles onto one backend. The first pick is therefore a
# deterministic split of IP + User-Agent, stored in the `nyx_sim_backend` cookie so
# later requests stay sticky.
#
# `$nyx_api_target` is a Docker address (re-resolved by resolver 127.0.0.11), not a
# static upstream name, so recreating a container behaves as before.
split_clients "${remote_addr}${http_user_agent}" $nyx_api_initial {
    50% "server:4000";
    *   "server-b:4000";
}

map $cookie_nyx_sim_backend $nyx_api_target {
    default $nyx_api_initial;
    "a"     "server:4000";
    "b"     "server-b:4000";
}

map $nyx_api_target $nyx_api_cookie {
    "server:4000" "a";
    default       "b";
}
