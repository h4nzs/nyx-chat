// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"fmt"

	"github.com/signalapp/keytransparency/db"
)

func openStore(file string) (db.TransparencyStore, error) {
	store, err := db.NewLDBTransparencyStore(file)
	if err != nil {
		return nil, fmt.Errorf("open KT database %s: %w", file, err)
	}
	return store, nil
}
