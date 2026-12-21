// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"crypto/mldsa"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v2"
)

const (
	defaultConfigDir = "/etc/nyx/kt-v2"
	defaultDBFile    = "/var/lib/nyx/kt-v2/tree.db"
	defaultAuditor   = "nyx-primary-auditor-v2"
)

type options struct {
	configDir         string
	dbFile            string
	auditorName       string
	auditorKey        string
	secondAuditorName string
	secondAuditorKey  string
	// addSecondAuditor upgrades an existing config in place (adds one missing
	// auditor key/name under api.auditors) without replacing the log identity.
	addSecondAuditor bool
	force            bool
}

func main() {
	opts := options{}
	flag.StringVar(&opts.configDir, "config-dir", defaultConfigDir, "config + key directory (root-only)")
	flag.StringVar(&opts.dbFile, "db", defaultDBFile, "v2 LevelDB location")
	flag.StringVar(&opts.auditorName, "auditor-name", defaultAuditor, "auditor name in `api.auditors`")
	flag.StringVar(&opts.auditorKey, "auditor-key", "", "auditor seed file (default <config-dir>/auditor.key)")
	flag.StringVar(&opts.secondAuditorName, "second-auditor-name", "", "optional second auditor name in `api.auditors` (separate host recommended)")
	flag.StringVar(&opts.secondAuditorKey, "second-auditor-key", "", "second auditor seed file (default <config-dir>/auditor-2.key)")
	flag.BoolVar(&opts.addSecondAuditor, "add-second-auditor", false, "with an existing config, add/verify the second auditor key+entry without changing the log identity")
	flag.BoolVar(&opts.force, "force", false, "rewrite existing config/keys (ERASES the old log identity)")
	flag.Parse()

	paths, err := initialize(opts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[kt-v2-init] %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("[kt-v2-init] config  : %s\n", paths.config)
	fmt.Printf("[kt-v2-init] database: %s\n", paths.db)
	fmt.Printf("[kt-v2-init] auditor : %s (key %s)\n", paths.auditorName, paths.auditorKey)
	if paths.secondAuditorName != "" {
		fmt.Printf("[kt-v2-init] auditor2: %s (key %s)\n", paths.secondAuditorName, paths.secondAuditorKey)
	}
	fmt.Printf("[kt-v2-init] mode    : ThirdPartyAuditing (ML-DSA-65)\n")
}

type paths struct {
	config            string
	db                string
	auditorKey        string
	auditorName       string
	secondAuditorKey  string
	secondAuditorName string
}

func initialize(opts options) (paths, error) {
	if strings.TrimSpace(opts.configDir) == "" {
		return paths{}, errors.New("config-dir is empty")
	}
	if strings.TrimSpace(opts.dbFile) == "" {
		return paths{}, errors.New("db is empty")
	}
	if strings.TrimSpace(opts.auditorName) == "" {
		return paths{}, errors.New("auditor-name is empty")
	}
	secondName := strings.TrimSpace(opts.secondAuditorName)
	if secondName == "" && strings.TrimSpace(opts.secondAuditorKey) != "" {
		return paths{}, errors.New("second-auditor-key requires second-auditor-name")
	}
	if secondName != "" && secondName == strings.TrimSpace(opts.auditorName) {
		return paths{}, errors.New("second-auditor-name must differ from auditor-name")
	}

	auditorKey := opts.auditorKey
	if auditorKey == "" {
		auditorKey = filepath.Join(opts.configDir, "auditor.key")
	}
	secondKey := opts.secondAuditorKey
	if secondName != "" && secondKey == "" {
		secondKey = filepath.Join(opts.configDir, "auditor-2.key")
	}
	configPath := filepath.Join(opts.configDir, "config.yaml")
	out := paths{
		config:            configPath,
		db:                opts.dbFile,
		auditorKey:        auditorKey,
		auditorName:       opts.auditorName,
		secondAuditorKey:  secondKey,
		secondAuditorName: secondName,
	}

	_, configErr := os.Stat(configPath)
	if configErr == nil && !opts.force {
		if opts.addSecondAuditor && secondName != "" {
			return ensureSecondAuditor(out, opts, secondName)
		}
		return out, fmt.Errorf("%s already exists — use -force only if you really want to replace the log identity", configPath)
	}
	if configErr != nil && !errors.Is(configErr, os.ErrNotExist) {
		return out, fmt.Errorf("check %s: %w", configPath, configErr)
	}
	if opts.addSecondAuditor {
		return out, fmt.Errorf("%s does not exist yet — omit -add-second-auditor for initial bootstrap", configPath)
	}

	for _, dir := range []string{opts.configDir, filepath.Dir(opts.dbFile)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return out, fmt.Errorf("create directory %s: %w", dir, err)
		}
	}

	signingSeed, err := randomSeed()
	if err != nil {
		return out, err
	}
	prefixKey, err := randomSeed()
	if err != nil {
		return out, err
	}
	openingKey, err := randomSeed()
	if err != nil {
		return out, err
	}
	auditorSeed, err := randomSeed()
	if err != nil {
		return out, err
	}
	auditorPrivate, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), auditorSeed)
	if err != nil {
		return out, fmt.Errorf("ML-DSA auditor key: %w", err)
	}
	auditorPublic := auditorPrivate.PublicKey().Bytes()

	secondSeed := []byte(nil)
	secondPublic := []byte(nil)
	if secondName != "" {
		secondSeed, err = randomSeed()
		if err != nil {
			return out, err
		}
		secondPrivate, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), secondSeed)
		if err != nil {
			return out, fmt.Errorf("ML-DSA second auditor key: %w", err)
		}
		secondPublic = secondPrivate.PublicKey().Bytes()
	}

	var auditors strings.Builder
	fmt.Fprintf(&auditors, "  auditors:\n    %q: %q\n", opts.auditorName, hex.EncodeToString(auditorPublic))
	if secondName != "" {
		fmt.Fprintf(&auditors, "    %q: %q\n", secondName, hex.EncodeToString(secondPublic))
	}

	config := fmt.Sprintf(`# NYX Key Transparency v2 — written by nyx-kt-v2-init.
# Do not edit by hand except to change keys with the documented procedure
# (NOTICE §2): changing the signing-key makes every old proof unverifiable.
api:
  signing-key: %q
  prefix-key: %q
  opening-key: %q
%s  distinguished: 1m
db:
  file: %q
`,
		hex.EncodeToString(signingSeed),
		hex.EncodeToString(prefixKey),
		hex.EncodeToString(openingKey),
		auditors.String(),
		opts.dbFile,
	)

	if err := writeFileAtomic(auditorKey, []byte(hex.EncodeToString(auditorSeed)+"\n")); err != nil {
		return out, err
	}
	if secondName != "" {
		if err := writeFileAtomic(secondKey, []byte(hex.EncodeToString(secondSeed)+"\n")); err != nil {
			return out, err
		}
	}
	if err := writeFileAtomic(configPath, []byte(config)); err != nil {
		return out, err
	}
	return out, nil
}

type configAuditorsFile struct {
	API struct {
		Auditors map[string]string `yaml:"auditors"`
	} `yaml:"api"`
}

// ensureSecondAuditor adds the second auditor to an existing config without
// touching the log signing/prefix/opening keys. It generates the seed only when
// the seed file and config entry are both absent; mismatches fail closed.
func ensureSecondAuditor(out paths, opts options, secondName string) (paths, error) {
	raw, err := os.ReadFile(out.config)
	if err != nil {
		return out, fmt.Errorf("read %s: %w", out.config, err)
	}
	var cfg configAuditorsFile
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return out, fmt.Errorf("parse %s: %w", out.config, err)
	}

	var seed []byte
	keyRaw, keyErr := os.ReadFile(out.secondAuditorKey)
	switch {
	case keyErr == nil:
		text := strings.TrimPrefix(strings.TrimSpace(string(keyRaw)), "0x")
		seed, err = hex.DecodeString(text)
		if err != nil {
			return out, fmt.Errorf("second auditor key %s is not hex: %w", out.secondAuditorKey, err)
		}
		if len(seed) != mldsa.PrivateKeySize {
			return out, fmt.Errorf("second auditor key %s is %d bytes, want %d", out.secondAuditorKey, len(seed), mldsa.PrivateKeySize)
		}
	case errors.Is(keyErr, os.ErrNotExist):
		if _, exists := cfg.API.Auditors[secondName]; exists {
			return out, fmt.Errorf("config already lists %q but its seed %s is missing — restore the seed or remove the config entry first", secondName, out.secondAuditorKey)
		}
		seed, err = randomSeed()
		if err != nil {
			return out, err
		}
	default:
		return out, fmt.Errorf("read second auditor key %s: %w", out.secondAuditorKey, keyErr)
	}

	privateKey, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), seed)
	if err != nil {
		return out, fmt.Errorf("ML-DSA second auditor key: %w", err)
	}
	publicHex := hex.EncodeToString(privateKey.PublicKey().Bytes())

	if existing, exists := cfg.API.Auditors[secondName]; exists {
		if existing != publicHex {
			return out, fmt.Errorf("config entry %q does not match %s — refusing to replace it", secondName, out.secondAuditorKey)
		}
		if keyErr != nil {
			if err := writeFileAtomic(out.secondAuditorKey, []byte(hex.EncodeToString(seed)+"\n")); err != nil {
				return out, err
			}
		}
		return out, nil
	}

	if keyErr != nil {
		if err := writeFileAtomic(out.secondAuditorKey, []byte(hex.EncodeToString(seed)+"\n")); err != nil {
			return out, err
		}
	}
	if err := insertAuditorEntry(out.config, secondName, publicHex); err != nil {
		return out, err
	}
	return out, nil
}

// insertAuditorEntry preserves comments and the existing keys: it inserts one
// indented line at the end of `api.auditors` in the generated config shape.
func insertAuditorEntry(configPath, name, publicHex string) error {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", configPath, err)
	}
	lines := strings.SplitAfter(string(raw), "\n")
	offset, insertAt, found := 0, -1, false
	for i, line := range lines {
		if strings.TrimSpace(line) == "auditors:" {
			insertAt = offset + len(line)
			found = true
			for _, next := range lines[i+1:] {
				if strings.TrimSpace(next) == "" {
					break
				}
				indent := len(next) - len(strings.TrimLeft(next, " "))
				if indent < 4 {
					break
				}
				insertAt += len(next)
			}
			break
		}
		offset += len(line)
	}
	if !found {
		return fmt.Errorf("%s has no `auditors:` block under api — add %s manually", configPath, name)
	}
	entry := fmt.Sprintf("    %q: %q\n", name, publicHex)
	updated := string(raw[:insertAt]) + entry + string(raw[insertAt:])
	if err := writeFileAtomic(configPath, []byte(updated)); err != nil {
		return err
	}
	// Re-parse to catch a misplaced insertion before reporting success.
	var check configAuditorsFile
	if err := yaml.Unmarshal([]byte(updated), &check); err != nil {
		return fmt.Errorf("updated config is not valid YAML: %w", err)
	}
	if check.API.Auditors[name] != publicHex {
		return fmt.Errorf("updated config does not contain auditor %q", name)
	}
	return nil
}

func randomSeed() ([]byte, error) {
	seed := make([]byte, mldsa.PrivateKeySize)
	if _, err := rand.Read(seed); err != nil {
		return nil, fmt.Errorf("read entropy: %w", err)
	}
	return seed, nil
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	temp, err := os.CreateTemp(dir, ".nyx-kt-v2-*")
	if err != nil {
		return fmt.Errorf("create temporary file in %s: %w", dir, err)
	}
	tempName := temp.Name()
	defer os.Remove(tempName)
	if err := temp.Chmod(0o600); err != nil {
		temp.Close()
		return fmt.Errorf("set mode %s: %w", tempName, err)
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return fmt.Errorf("write %s: %w", tempName, err)
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return fmt.Errorf("sync %s: %w", tempName, err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close %s: %w", tempName, err)
	}
	if err := os.Rename(tempName, path); err != nil {
		return fmt.Errorf("install %s: %w", path, err)
	}
	return nil
}
