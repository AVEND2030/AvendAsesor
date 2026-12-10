import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AdminModal } from "./admin-modal";

function renderModal(onClose = vi.fn()) {
  render(
    <AdminModal onClose={onClose} open showCloseFooter={false} title="Prueba">
      <button type="button">Primero</button>
      {/* Los bloques plegados del panel de accesos usan `inert`, no
          `disabled`: sus controles siguen enviándose con el formulario. */}
      <div inert>
        <button type="button">Oculto</button>
      </div>
    </AdminModal>,
  );
  return onClose;
}

describe("AdminModal — trampa de foco", () => {
  it("al abrir lleva el foco al panel y Escape lo cierra", () => {
    const onClose = renderModal();
    const dialog = screen.getByRole("dialog", { name: "Prueba" });

    expect(dialog).toHaveFocus();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Tab no entra en los controles de un bloque inert", () => {
    renderModal();
    const dialog = screen.getByRole("dialog", { name: "Prueba" });
    const first = screen.getByRole("button", { name: "Cerrar" });
    const last = screen.getByRole("button", { name: "Primero" });
    const hidden = screen.getByRole("button", { name: "Oculto" });

    // Con el foco en el último control visible, Tab vuelve al primero del
    // diálogo; sin el filtro de `inert` el último sería «Oculto» y no habría
    // vuelta, así que el foco se quedaría donde estaba.
    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(first).toHaveFocus();
    expect(hidden).not.toHaveFocus();

    // Y en sentido inverso, Shift+Tab desde el primero va al último visible.
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    expect(hidden).not.toHaveFocus();
  });
});
