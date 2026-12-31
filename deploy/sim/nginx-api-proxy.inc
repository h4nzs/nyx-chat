# API locations shared by the same-origin and split-origin profiles. The variables
# `$nyx_api`, `$nyx_relay`, and `$nyx_ohttp_relay` MUST be set in the `server` block
# that includes this file (nginx does not inherit `set` across files).

location = /api/ohttp/relay {
    rewrite ^/api/ohttp/relay$ /relay break;
    proxy_pass http://$nyx_ohttp_relay;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}

# The two PIR shares use two different relays.
location = /api/ohttp/relay-a {
    rewrite ^/api/ohttp/relay-a$ /relay break;
    proxy_pass http://$nyx_ohttp_relay_a;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}

location = /api/ohttp/relay-b {
    rewrite ^/api/ohttp/relay-b$ /relay break;
    proxy_pass http://$nyx_ohttp_relay_b;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_read_timeout 30s;
}


# Preview egress: separate relay (edge) -> separate gateway host. Config is public
# keys only; nginx strips cookies before either upstream.
location = /api/ohttp/preview/config {
    rewrite ^/api/ohttp/preview/config$ /config break;
    proxy_pass http://$nyx_preview_egress;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Cookie "";
    proxy_read_timeout 15s;
}

location = /api/ohttp/preview/relay {
    rewrite ^/api/ohttp/preview/relay$ /relay break;
    proxy_pass http://$nyx_ohttp_relay_preview;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
    proxy_set_header Cookie "";
    client_max_body_size 8m;
    proxy_read_timeout 30s;
}

location /api/ {
    proxy_pass http://$nyx_api;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
}

location /socket.io/ {
    # WSS fallback = the separate `relay` process on core.
    proxy_pass http://$nyx_relay;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}

location /uploads/ {
    proxy_pass http://$nyx_api;
    proxy_set_header Host $host;
}

location = /health {
    proxy_pass http://$nyx_api/health;
    proxy_set_header Host $host;
}
