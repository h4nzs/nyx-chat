// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact admin@nyx-app.my.id.

package main

import (
	"fmt"

	"github.com/signalapp/keytransparency/db"
)

func openStore(file string) (db.TransparencyStore, error) {
	store, err := db.NewLDBTransparencyStore(file)
	if err != nil {
		return nil, fmt.Errorf("buka basis data KT %s: %w", file, err)
	}
	return store, nil
}
