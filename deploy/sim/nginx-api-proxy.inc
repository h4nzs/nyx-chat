# [deploy/sim] Lokasi API yang dipakai baik oleh profil same-origin maupun
# split-origin. Variabel `$nyx_api` dan `$nyx_ohttp_relay` WAJIB di-set di blok
# `server` yang meng-include file ini (nginx tidak mewarisi `set` antar file).

location = /api/ohttp/relay {
    rewrite ^/api/ohttp/relay$ /relay break;
    proxy_pass http://$nyx_ohttp_relay;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header CF-Connecting-IP $remote_addr;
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
    proxy_pass http://$nyx_api;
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
