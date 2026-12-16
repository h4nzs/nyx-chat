// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export default function Alert({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="p-3 rounded-lg card-neumorphic text-destructive border border-destructive/30"
    >
      {message}
    </div>
  )
}
