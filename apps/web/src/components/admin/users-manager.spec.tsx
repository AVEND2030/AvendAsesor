import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdministrativeUserAction } from "@/app/admin/actions";
import type { AdminActionState } from "@/lib/admin-api/action-state";
import type {
  AdministrativeUser,
  AdministrativeUserCounts,
  AdministrativeUserPage,
  AdminModulePermission,
} from "@/lib/admin-api/types";
import type { ParsedUserDirectoryQuery } from "@/lib/admin-api/user-directory";
import { UsersManager } from "./users-manager";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/app/admin/actions", () => ({
  createAdministrativeUserAction: vi.fn(async () => ({ status: "idle" })),
  sendPasswordResetAction: vi.fn(async () => ({ status: "idle" })),
  setAdminModuleGrantsAction: vi.fn(async () => ({ status: "idle" })),
  setAdminModulePermissionAction: vi.fn(async () => ({ status: "idle" })),
  updateAccessWindowAction: vi.fn(async () => ({ status: "idle" })),
  updateAdministrativeUserAction: vi.fn(async () => ({ status: "idle" })),
}));

const users: AdministrativeUser[] = [
  {
    accessExpiresAt: null,
    accessStartAt: "2026-01-01T05:00:00.000Z",
    accessState: "activo",
    accountStatus: "active",
    createdByName: null,
    email: "maria@example.test",
    phone: "987654321",
    fullName: "María Docente",
    id: "u1",
    lastAccessAt: "2026-08-01T10:00:00.000Z",
    role: "docente",
  },
  {
    accessExpiresAt: "2026-09-10T04:59:59.999Z",
    accessStartAt: null,
    accessState: "por_vencer",
    accountStatus: "active",
    createdByName: "Superadministrador Demo",
    email: "ana@example.test",
    phone: null,
    fullName: "Ana PorVencer",
    id: "u2",
    lastAccessAt: null,
    role: "docente",
  },
  {
    accessExpiresAt: "2026-08-01T04:59:59.999Z",
    accessStartAt: null,
    accessState: "expirado",
    accountStatus: "active",
    createdByName: null,
    email: null,
    phone: null,
    fullName: "Luis Expirado",
    id: "u3",
    lastAccessAt: null,
    role: "docente",
  },
  {
    accessExpiresAt: null,
    accessStartAt: null,
    accessState: "pausado",
    accountStatus: "suspended",
    createdByName: null,
    email: "pedro@example.test",
    phone: "912345678",
    fullName: "Pedro Pausado",
    id: "u4",
    lastAccessAt: null,
    role: "docente",
  },
];

const counts: AdministrativeUserCounts = {
  active: 12,
  expired: 2,
  expiringSoon: 3,
  suspended: 1,
  total: 15,
};

const page: AdministrativeUserPage = {
  items: users,
  limit: 4,
  offset: 0,
  total: 15,
};

const query: ParsedUserDirectoryQuery = {
  group: "docente",
  page: 1,
  status: "all",
};

const TODAY = "2026-09-05";
const API = "http://localhost:3001";

/** Ventana de administradores: un administrador y un superadministrador. */
const adminUser: AdministrativeUser = {
  accessExpiresAt: null,
  accessStartAt: null,
  accessState: "activo",
  accountStatus: "active",
  createdByName: "Superadministrador Demo",
  email: "alba@example.test",
  phone: null,
  fullName: "Alba Admin",
  id: "a1",
  lastAccessAt: null,
  role: "admin",
};

const superUser: AdministrativeUser = {
  ...adminUser,
  email: "sara@example.test",
  fullName: "Sara Super",
  id: "s1",
  role: "superadmin",
};

const moduleTree = [
  { id: "m1", name: "Remuneraciones", parentModuleId: null },
  { id: "m2", name: "Escala", parentModuleId: "m1" },
  { id: "m3", name: "Licencias", parentModuleId: null },
];

const permissions: AdminModulePermission[] = [
  {
    canAccess: true,
    fullName: "Alba Admin",
    moduleIds: ["m1"],
    role: "admin",
    updatedAt: null,
    updatedBy: null,
    userId: "a1",
  },
  {
    canAccess: true,
    fullName: "Sara Super",
    moduleIds: [],
    role: "superadmin",
    updatedAt: null,
    updatedBy: null,
    userId: "s1",
  },
];

const staffPage: AdministrativeUserPage = {
  items: [adminUser, superUser],
  limit: 25,
  offset: 0,
  total: 2,
};

const staffQuery: ParsedUserDirectoryQuery = { ...query, group: "staff" };

/** The row of a given user, so a badge is asserted on its own row. */
function rowFor(name: string): HTMLElement {
  const row = screen
    .getAllByRole("row")
    .find((item) => within(item).queryByRole("heading", { name }));
  if (!row) throw new Error('No row for ' + name);
  return row;
}

/** Botón de acción de la fila (icono con nombre accesible). */
function actionFor(name: string, action: string): HTMLElement {
  return within(rowFor(name)).getByRole("button", { name: action });
}

/** Abre el diálogo de una acción de fila y lo devuelve. */
function openRowDialog(name: string, action: string): HTMLElement {
  fireEvent.click(actionFor(name, action));
  return screen.getByRole("dialog", { name: action });
}

describe("UsersManager", () => {
  it("shows the protected directory page and exact result range", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    expect(
      screen.queryByText(/Vista de superadministrador/i),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "María Docente" }),
    ).toBeVisible();
    const table = screen.getByRole("table", {
      name: "Usuarios filtrados con su rol, estado, vigencia y acciones",
    });
    expect(within(table).getAllByRole("columnheader")).toHaveLength(6);
    expect(within(table).getByRole("columnheader", { name: "Estado" })).toBeVisible();
    expect(screen.getByText("Mostrando 1–4 de 15 usuarios.")).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: "Editar acceso" }),
    ).toHaveLength(4);
    expect(
      screen.getAllByRole("button", { name: "Extender vigencia" }),
    ).toHaveLength(4);
  });

  it("labels every derived access state as text, not colour alone", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    // selector: "span" separa la insignia de las <option> del formulario.
    const badge = (name: string, label: string) =>
      within(rowFor(name)).getByText(label, { selector: "span" });

    expect(badge("María Docente", "Activo")).toBeVisible();
    expect(badge("Ana PorVencer", "Por vencer")).toBeVisible();
    expect(badge("Luis Expirado", "Expirado")).toBeVisible();
    expect(badge("Pedro Pausado", "Pausado")).toBeVisible();
  });

  it("shows the access window of each user with explicit empty wording", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    expect(screen.getAllByText(/Sin vencimiento/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Sin definir/).length).toBeGreaterThan(0);
  });

  it("shows the real bucket counts next to each state filter", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    expect(screen.getByRole("link", { name: /Todos/ })).toHaveTextContent("15");
    expect(screen.getByRole("link", { name: /Activos/ })).toHaveTextContent(
      "12",
    );
    expect(screen.getByRole("link", { name: /Por vencer/ })).toHaveTextContent(
      "3",
    );
    expect(screen.getByRole("link", { name: /Vencidos/ })).toHaveTextContent(
      "2",
    );
    expect(screen.getByRole("link", { name: /Inactivos/ })).toHaveTextContent(
      "1",
    );
  });

  it("moves group, state and pagination filters through stable URLs", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    expect(
      screen.getByRole("link", { name: "Administradores" }),
    ).toHaveAttribute("href", "/admin/users?group=staff");
    expect(screen.getByRole("link", { name: /Inactivos/ })).toHaveAttribute(
      "href",
      "/admin/users?status=pausado",
    );
    expect(screen.getByRole("link", { name: /Por vencer/ })).toHaveAttribute(
      "href",
      "/admin/users?status=por_vencer",
    );
    expect(screen.getByRole("link", { name: "Siguiente" })).toHaveAttribute(
      "href",
      "/admin/users?page=2",
    );
  });

  it("cada acción de fila abre su propia ventana, no un despliegue en la fila", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const maria = rowFor("María Docente");
    expect(within(maria).queryByRole("dialog")).toBeNull();

    fireEvent.click(actionFor("María Docente", "Editar acceso"));
    const dialog = screen.getByRole("dialog", { name: "Editar acceso" });
    expect(dialog).toBeVisible();
    expect(maria.contains(dialog)).toBe(false);
    expect(
      within(dialog).getByLabelText("Motivo (queda auditado)"),
    ).toBeRequired();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Editar acceso" }),
    ).toBeNull();
    expect(actionFor("María Docente", "Editar acceso")).toHaveFocus();
  });

  it("la suspensión se confirma en su propia ventana con tono de peligro", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    fireEvent.click(actionFor("María Docente", "Suspender acceso"));
    const dialog = screen.getByRole("dialog", { name: "Suspender acceso" });

    expect(
      within(dialog).getByText(/no un borrado/i),
    ).toBeVisible();
    expect(
      within(dialog).getByLabelText(/Motivo de la suspensión/),
    ).toBeRequired();
  });

  it("prefills the access window as the calendar day seen in Lima", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const mariaDialog = openRowDialog("María Docente", "Extender vigencia");
    expect(within(mariaDialog).getByLabelText("Inicio")).toHaveValue(
      "2026-01-01",
    );
    expect(within(mariaDialog).getByLabelText("Fin")).toHaveValue("");
    fireEvent.keyDown(mariaDialog, { key: "Escape" });

    const anaDialog = openRowDialog("Ana PorVencer", "Extender vigencia");
    expect(within(anaDialog).getByLabelText("Fin")).toHaveValue("2026-09-09");
  });

  it("binds the vigencia fields to the names the server action reads", () => {
    // A renamed field would silently clear the access window instead of
    // extending it, so the contract is asserted here and not just visually.
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const dialog = openRowDialog("María Docente", "Extender vigencia");
    const start = within(dialog).getByLabelText("Inicio");
    const expiry = within(dialog).getByLabelText("Fin");

    expect(start).toHaveAttribute("name", "accessStartAt");
    expect(expiry).toHaveAttribute("name", "accessExpiresAt");
    expect(start).toHaveAttribute("type", "date");
    expect(expiry).toHaveAttribute("type", "date");
  });

  it("stops an expired user from being sent a past expiry", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const dialog = openRowDialog("Luis Expirado", "Extender vigencia");
    const expiry = within(dialog).getByLabelText("Fin");

    // Prefilled with the past date it already had, so the minimum is what
    // keeps the main flow of the "Expirados" filter actionable.
    expect(expiry).toHaveValue("2026-07-31");
    expect(expiry).toHaveAttribute("min", TODAY);
  });

  it("la ventana de Usuarios ofrece su alta, la importación y la exportación", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const actions = screen.getByRole("group", { name: "Acciones de usuarios" });
    expect(
      within(actions).getByRole("button", { name: "Agregar usuario" }),
    ).toHaveTextContent("Agregar usuario");
    expect(
      within(actions).getByRole("button", { name: "Importar" }),
    ).toBeVisible();
    expect(within(actions).getByRole("link", { name: "Exportar" })).toBeVisible();

    // El alta de administrador no se ofrece en esta ventana. Su diálogo sigue
    // montado y oculto para no perder un borrador al cambiar de ventana, así
    // que la aserción se hace dentro de la barra y por diálogos visibles.
    expect(
      within(actions).queryByRole("button", { name: "Agregar administrador" }),
    ).toBeNull();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);

    const emails = screen.getAllByLabelText("Correo electrónico");
    expect(emails[0]).toHaveAttribute("name", "email");
    expect(emails[0]).toHaveAttribute("type", "email");
    expect(emails[0]).toBeRequired();
    expect(screen.getAllByLabelText("Nombre y apellidos")[0]).toHaveAttribute(
      "name",
      "fullName",
    );
    expect(screen.getAllByLabelText("Celular (opcional)")[0]).toHaveAttribute(
      "name",
      "phone",
    );
    // El rol viaja oculto: distingue el alta de administrador de la de docente.
    expect(screen.getByDisplayValue("docente")).toHaveAttribute("name", "role");
  });

  it("la ventana de Administradores ofrece solo su alta y la exportación", () => {
    render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={staffPage}
        permissions={permissions}
        query={staffQuery}
        today={TODAY}
      />,
    );

    const actions = screen.getByRole("group", { name: "Acciones de usuarios" });
    expect(
      within(actions).getByRole("button", { name: "Agregar administrador" }),
    ).toHaveTextContent("Agregar administrador");
    expect(within(actions).getByRole("link", { name: "Exportar" })).toBeVisible();
    // Crear docentes e importarlos pertenece a la otra ventana.
    expect(
      within(actions).queryByRole("button", { name: "Agregar usuario" }),
    ).toBeNull();
    expect(within(actions).queryByRole("button", { name: "Importar" })).toBeNull();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);

    expect(screen.getByDisplayValue("admin")).toHaveAttribute("name", "role");
    expect(
      screen.getByDisplayValue("admin"),
    ).toHaveAttribute("type", "hidden");
  });

  it("shows the contact details and who registered each user", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const maria = rowFor("María Docente");
    // El dato se ve en la fila; la ficha de solo lectura vive en su diálogo.
    expect(within(maria).getAllByText("maria@example.test").length).toBe(1);
    expect(within(maria).getAllByText("987654321").length).toBe(1);

    const mariaDialog = openRowDialog("María Docente", "Ver ficha");
    expect(within(mariaDialog).getByText("maria@example.test")).toBeVisible();
    expect(within(mariaDialog).getByText("987654321")).toBeVisible();
    fireEvent.keyDown(mariaDialog, { key: "Escape" });

    const anaDialog = openRowDialog("Ana PorVencer", "Ver ficha");
    expect(
      within(anaDialog).getByText("Superadministrador Demo"),
    ).toBeVisible();

    // Sin correo ni celular se dice explicitamente, no se deja en blanco.
    const luis = rowFor("Luis Expirado");
    expect(within(luis).getAllByText("Sin correo").length).toBe(1);
    expect(within(luis).getAllByText("Sin celular").length).toBe(1);
  });

  it("la exportación lleva los filtros visibles y no ofrece importar aquí", () => {
    render(
      <UsersManager apiBaseUrl={API}
        counts={counts}
        page={page}
        query={{ ...query, group: "staff", search: "Ana", status: "expirado" }}
        today={TODAY}
      />,
    );

    expect(screen.getByRole("link", { name: "Exportar" })).toHaveAttribute(
      "href",
      "/api/admin/users/export?group=staff&search=Ana&accessState=expirado",
    );
    // La importación crea docentes: solo se ofrece en la ventana de Usuarios.
    expect(screen.queryByRole("button", { name: "Importar" })).toBeNull();
  });

  it("submits server-side search while preserving active filters", () => {
    render(
      <UsersManager apiBaseUrl={API}
        counts={counts}
        today={TODAY}
        page={{ ...page, items: [], offset: 25, total: 0 }}
        query={{
          group: "staff",
          page: 2,
          search: "Ana",
          status: "activo",
        }}
      />,
    );

    const search = screen.getByRole("searchbox", { name: "Buscar usuario" });
    expect(search).toHaveAttribute("name", "search");
    expect(search).toHaveAttribute("maxlength", "160");
    expect(search).toHaveValue("Ana");
    expect(screen.getByDisplayValue("staff")).toHaveAttribute("name", "group");
    expect(screen.getByDisplayValue("activo")).toHaveAttribute(
      "name",
      "status",
    );
    expect(screen.getByRole("link", { name: "Limpiar" })).toHaveAttribute(
      "href",
      "/admin/users?group=staff&status=activo",
    );
  });

  it("clears the uncontrolled search field after URL navigation", () => {
    const { rerender } = render(
      <UsersManager apiBaseUrl={API}
        counts={counts}
        page={page}
        query={{ ...query, search: "María" }}
        today={TODAY}
      />,
    );
    expect(
      screen.getByRole("searchbox", { name: "Buscar usuario" }),
    ).toHaveValue("María");

    rerender(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    expect(
      screen.getByRole("searchbox", { name: "Buscar usuario" }),
    ).toHaveValue("");
  });

  it("discards an unsubmitted search draft when another filter navigates", () => {
    const initialQuery = { ...query, search: "María" };
    const { rerender } = render(
      <UsersManager apiBaseUrl={API} counts={counts} page={page} query={initialQuery} today={TODAY} />,
    );
    const search = screen.getByRole("searchbox", { name: "Buscar usuario" });
    fireEvent.change(search, { target: { value: "Borrador sin enviar" } });
    expect(search).toHaveValue("Borrador sin enviar");

    rerender(
      <UsersManager apiBaseUrl={API}
        counts={counts}
        page={page}
        query={{ ...initialQuery, status: "activo" }}
        today={TODAY}
      />,
    );

    expect(
      screen.getByRole("searchbox", { name: "Buscar usuario" }),
    ).toHaveValue("María");
  });

  it("ofrece vigencias rápidas de 3, 6 y 12 meses y anuncia la fecha", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    // Ana no tiene fecha de inicio: la vigencia rápida la completa.
    const dialog = openRowDialog("Ana PorVencer", "Extender vigencia");
    fireEvent.click(within(dialog).getByRole("button", { name: "6 meses" }));

    expect(within(dialog).getByText(/Vigencia hasta/)).toBeVisible();
    // 2026-09-05 + 6 meses = 2027-03-05 en Lima.
    expect(within(dialog).getByLabelText("Fin")).toHaveValue("2027-03-05");
    expect(within(dialog).getByLabelText("Inicio")).toHaveValue("2026-09-05");
  });

  it("una fecha de inicio existente no se pisa al usar la vigencia rápida", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const dialog = openRowDialog("María Docente", "Extender vigencia");
    fireEvent.click(within(dialog).getByRole("button", { name: "3 meses" }));

    // María ya tenía inicio: se conserva y solo cambia el fin.
    expect(within(dialog).getByLabelText("Inicio")).toHaveValue("2026-01-01");
    expect(within(dialog).getByLabelText("Fin")).toHaveValue("2026-12-05");
  });

  it("ajusta fin de mes al usar vigencia rápida en un mes más corto", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today="2026-01-31" />);

    const dialog = openRowDialog("Ana PorVencer", "Extender vigencia");
    fireEvent.click(within(dialog).getByRole("button", { name: "3 meses" }));

    expect(within(dialog).getByLabelText("Fin")).toHaveValue("2026-04-30");
  });

  it("solo las cuentas activas ofrecen suspender y todas ofrecen el enlace de contraseña", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    // María, Ana y Luis están activos; Pedro está pausado.
    expect(screen.getAllByRole("button", { name: "Ver ficha" })).toHaveLength(4);
    expect(
      screen.getAllByRole("button", { name: "Enviar enlace de contraseña" }),
    ).toHaveLength(4);
    expect(
      screen.getAllByRole("button", { name: "Suspender acceso" }),
    ).toHaveLength(3);
  });

  it("la ficha muestra el estado de la cuenta y quién la creó", () => {
    render(<UsersManager apiBaseUrl={API} counts={counts} page={page} query={query} today={TODAY} />);

    const dialog = openRowDialog("Pedro Pausado", "Ver ficha");

    expect(within(dialog).getByText("Estado de la cuenta")).toBeVisible();
    expect(within(dialog).getAllByText("Pausada").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("Creado por")).toBeVisible();
  });
});

describe("UsersManager — barra de acciones", () => {
  beforeEach(() => {
    vi.mocked(createAdministrativeUserAction).mockReset();
    vi.mocked(createAdministrativeUserAction).mockResolvedValue({
      status: "idle",
    });
  });

  function renderManager() {
    render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        page={page}
        query={query}
        today={TODAY}
      />,
    );
    const bar = screen.getByRole("group", { name: "Acciones de usuarios" });
    return {
      bar,
      docente: within(bar).getByRole("button", { name: "Agregar usuario" }),
      exportLink: within(bar).getByRole("link", { name: "Exportar" }),
      importButton: within(bar).getByRole("button", { name: "Importar" }),
    };
  }

  function renderStaffManager() {
    render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={staffPage}
        permissions={permissions}
        query={staffQuery}
        today={TODAY}
      />,
    );
    const bar = screen.getByRole("group", { name: "Acciones de usuarios" });
    return {
      admin: within(bar).getByRole("button", { name: "Agregar administrador" }),
      bar,
      exportLink: within(bar).getByRole("link", { name: "Exportar" }),
    };
  }

  /** Paneles de formulario visibles ahora mismo (los ocultos no cuentan). */
  function visiblePanels() {
    return screen.queryAllByRole("dialog");
  }

  it("carga con las acciones de su ventana y ningún formulario desplegado", () => {
    const { bar, docente, exportLink, importButton } = renderManager();

    for (const trigger of [docente, importButton]) {
      expect(trigger).toHaveAttribute("type", "button");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      // aria-controls apunta a un panel que existe, aunque esté oculto.
      const controlled = document.getElementById(
        trigger.getAttribute("aria-controls") ?? "",
      );
      expect(controlled).not.toBeNull();
      expect(controlled).not.toBeVisible();
    }
    // Alta e importación como botones; la exportación es un enlace.
    expect(within(bar).getAllByRole("button")).toHaveLength(2);
    expect(exportLink).toHaveAttribute("href", "/api/admin/users/export");
    expect(visiblePanels()).toHaveLength(0);
  });

  it("la ventana de Administradores carga con una sola alta", () => {
    const { admin, bar, exportLink } = renderStaffManager();

    expect(admin).toHaveAttribute("type", "button");
    expect(admin).toHaveAttribute("aria-expanded", "false");
    // aria-controls resuelve al panel oculto, igual que en la otra ventana.
    const controlled = document.getElementById(
      admin.getAttribute("aria-controls") ?? "",
    );
    expect(controlled).not.toBeNull();
    expect(controlled).not.toBeVisible();
    expect(within(bar).getAllByRole("button")).toHaveLength(1);
    expect(exportLink).toHaveAttribute(
      "href",
      "/api/admin/users/export?group=staff",
    );
    expect(visiblePanels()).toHaveLength(0);
  });

  it("mantiene un solo panel abierto a la vez", () => {
    const { docente, importButton } = renderManager();

    fireEvent.click(docente);
    expect(visiblePanels()).toHaveLength(1);
    const dialog = screen.getByRole("dialog", {
      name: "Agregar usuario docente",
    });
    expect(dialog).toBeVisible();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(docente).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(importButton);
    expect(visiblePanels()).toHaveLength(1);
    expect(
      screen.getByRole("dialog", { name: "Importar usuarios desde Excel" }),
    ).toBeVisible();
    expect(docente).toHaveAttribute("aria-expanded", "false");
    expect(importButton).toHaveAttribute("aria-expanded", "true");
  });

  it("abrir un formulario no mueve ni cambia los botones de la barra", () => {
    const { bar, docente, importButton } = renderManager();
    const controls = () => [...bar.querySelectorAll("button, a")];
    const before = controls();
    const classesBefore = before.map((control) => control.className);

    for (const trigger of [docente, importButton]) {
      fireEvent.click(trigger);
      const panel = screen.getByRole("dialog");

      // Mismos botones, mismo orden, mismas clases: solo cambia aria-expanded.
      expect(controls()).toEqual(before);
      expect(controls().map((control) => control.className)).toEqual(
        classesBefore,
      );
      // El formulario se pinta en un portal, nunca dentro de la barra.
      expect(bar.contains(panel)).toBe(false);
      expect(within(bar).queryByRole("textbox")).toBeNull();
    }
  });

  it("al abrir lleva el foco al panel y «Cerrar» lo devuelve al botón", () => {
    const { docente } = renderManager();

    fireEvent.click(docente);
    const panel = screen.getByRole("dialog", {
      name: "Agregar usuario docente",
    });
    expect(panel).toHaveFocus();

    fireEvent.click(within(panel).getByRole("button", { name: "Cerrar" }));

    expect(visiblePanels()).toHaveLength(0);
    expect(docente).toHaveAttribute("aria-expanded", "false");
    expect(docente).toHaveFocus();
  });

  it("mantiene el foco dentro del modal y bloquea el desplazamiento de fondo", () => {
    const { docente } = renderManager();

    fireEvent.click(docente);
    const dialog = screen.getByRole("dialog", {
      name: "Agregar usuario docente",
    });
    const first = within(dialog).getByRole("button", { name: "Cerrar" });
    const last = within(dialog).getByRole("button", {
      name: "Cerrar formulario",
    });
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();

    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(first).toHaveFocus();

    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.click(first);
    expect(document.body.style.overflow).toBe("");
    expect(docente).toHaveFocus();
  });

  it("también se cierra con «Cerrar formulario» al pie del panel", () => {
    const { importButton } = renderManager();

    fireEvent.click(importButton);
    fireEvent.click(
      screen.getByRole("button", { name: "Cerrar formulario" }),
    );

    expect(visiblePanels()).toHaveLength(0);
    expect(importButton).toHaveFocus();
  });

  it("Escape cierra el panel aunque el foco esté en un campo", async () => {
    const user = userEvent.setup();
    const { admin } = renderStaffManager();

    await user.click(admin);
    const panel = screen.getByRole("dialog", { name: "Agregar administrador" });
    await user.click(within(panel).getByLabelText("Nombre y apellidos"));
    await user.keyboard("{Escape}");

    expect(visiblePanels()).toHaveLength(0);
    expect(admin).toHaveAttribute("aria-expanded", "false");
    expect(admin).toHaveFocus();
  });

  it("pulsar otra vez el botón abierto repliega su formulario", () => {
    const { docente } = renderManager();

    fireEvent.click(docente);
    fireEvent.click(docente);

    expect(visiblePanels()).toHaveLength(0);
    expect(docente).toHaveAttribute("aria-expanded", "false");
  });

  it("conserva lo escrito al cambiar de formulario y volver", () => {
    const { docente, importButton } = renderManager();

    fireEvent.click(docente);
    const name = within(
      screen.getByRole("dialog", { name: "Agregar usuario docente" }),
    ).getByLabelText("Nombre y apellidos");
    fireEvent.change(name, { target: { value: "Rosa Borrador" } });
    fireEvent.click(importButton);
    fireEvent.click(docente);

    expect(name).toHaveValue("Rosa Borrador");
  });

  it("tras un alta confirmada cierra el panel y el formulario vuelve vacío", async () => {
    const user = userEvent.setup();
    vi.mocked(createAdministrativeUserAction).mockResolvedValueOnce({
      message: "Usuario registrado. Recibirá un correo para crear su contraseña.",
      status: "success",
    });
    const { docente } = renderManager();

    await user.click(docente);
    let panel = screen.getByRole("dialog", { name: "Agregar usuario docente" });
    await user.type(
      within(panel).getByLabelText("Nombre y apellidos"),
      "Rosa Nueva",
    );
    await user.type(
      within(panel).getByLabelText("Correo electrónico"),
      "rosa@example.test",
    );
    await user.click(
      within(panel).getByRole("button", { name: "Registrar usuario" }),
    );

    await waitFor(() => expect(visiblePanels()).toHaveLength(0));
    expect(createAdministrativeUserAction).toHaveBeenCalledTimes(1);
    expect(docente).toHaveAttribute("aria-expanded", "false");
    expect(docente).toHaveFocus();

    // Al volver a abrirlo no queda el aviso del registro anterior.
    await user.click(docente);
    panel = screen.getByRole("dialog", { name: "Agregar usuario docente" });
    expect(within(panel).getByLabelText("Nombre y apellidos")).toHaveValue("");
    expect(within(panel).queryByText(/Usuario registrado/)).toBeNull();
  });

  it("si el alta falla, el panel sigue abierto con el aviso", async () => {
    const user = userEvent.setup();
    vi.mocked(createAdministrativeUserAction).mockResolvedValueOnce({
      message: "No se pudo registrar al usuario. Inténtalo de nuevo.",
      status: "error",
    });
    const { docente } = renderManager();

    await user.click(docente);
    const panel = screen.getByRole("dialog", {
      name: "Agregar usuario docente",
    });
    await user.type(
      within(panel).getByLabelText("Nombre y apellidos"),
      "Rosa Nueva",
    );
    await user.type(
      within(panel).getByLabelText("Correo electrónico"),
      "rosa@example.test",
    );
    await user.click(
      within(panel).getByRole("button", { name: "Registrar usuario" }),
    );

    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "No se pudo registrar",
    );
    expect(panel).toBeVisible();
    expect(docente).toHaveAttribute("aria-expanded", "true");
  });

  it("un alta que termina con otro formulario abierto no cierra ese otro", async () => {
    const user = userEvent.setup();
    let finish: ((state: AdminActionState) => void) | undefined;
    vi.mocked(createAdministrativeUserAction).mockImplementationOnce(
      () =>
        new Promise<AdminActionState>((resolve) => {
          finish = resolve;
        }),
    );
    const { docente, importButton } = renderManager();

    await user.click(docente);
    const docentePanel = screen.getByRole("dialog", {
      name: "Agregar usuario docente",
    });
    await user.type(
      within(docentePanel).getByLabelText("Nombre y apellidos"),
      "Rosa Nueva",
    );
    await user.type(
      within(docentePanel).getByLabelText("Correo electrónico"),
      "rosa@example.test",
    );
    await user.click(
      within(docentePanel).getByRole("button", { name: "Registrar usuario" }),
    );
    await waitFor(() => expect(finish).toBeDefined());

    await user.click(importButton);
    await act(async () => {
      finish?.({ message: "Usuario registrado.", status: "success" });
    });

    expect(
      screen.getByRole("dialog", { name: "Importar usuarios desde Excel" }),
    ).toBeVisible();
    expect(importButton).toHaveAttribute("aria-expanded", "true");
  });
});

describe("UsersManager — cambio de ventana", () => {
  it("cierra el alta abierta, no la reabre al volver y deja el foco en la pestaña", () => {
    const { rerender } = render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        page={page}
        query={query}
        today={TODAY}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Agregar usuario" }));
    expect(screen.queryAllByRole("dialog")).toHaveLength(1);

    rerender(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={staffPage}
        permissions={permissions}
        query={staffQuery}
        today={TODAY}
      />,
    );

    // La ventana nueva no arrastra el alta de la anterior…
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    // …y el foco queda en la pestaña, no perdido en el documento.
    expect(screen.getByRole("link", { name: "Administradores" })).toHaveFocus();

    rerender(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        page={page}
        query={query}
        today={TODAY}
      />,
    );

    // Al volver no se reabre sola.
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "Agregar usuario" }),
    ).toHaveAttribute("aria-expanded", "false");
  });
});

describe("UsersManager — administrar accesos de un administrador", () => {
  function renderStaff(list: AdminModulePermission[]) {
    return render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={staffPage}
        permissions={list}
        query={staffQuery}
        today={TODAY}
      />,
    );
  }

  it("un docente no ofrece «Administrar accesos»", () => {
    render(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={page}
        permissions={permissions}
        query={query}
        today={TODAY}
      />,
    );

    expect(screen.getAllByRole("row").length).toBeGreaterThan(1);
    expect(
      screen.queryByRole("button", { name: "Administrar accesos" }),
    ).toBeNull();
  });

  it("abre «Acceso a Módulos» con el usuario de la fila y el motivo obligatorio", () => {
    renderStaff(permissions);

    // El superadministrador conserva acceso total: no se configura aquí.
    expect(
      within(rowFor("Sara Super")).queryByRole("button", {
        name: "Administrar accesos",
      }),
    ).toBeNull();

    fireEvent.click(actionFor("Alba Admin", "Administrar accesos"));
    const dialog = screen.getByRole("dialog", { name: "Acceso a Módulos" });

    expect(dialog).toBeVisible();
    // El diálogo cuelga del cuerpo, no de la fila.
    expect(rowFor("Alba Admin").contains(dialog)).toBe(false);
    expect(within(dialog).getByText("Acceso al área")).toBeVisible();
    expect(within(dialog).getByText("Módulos permitidos")).toBeVisible();

    const targets = within(dialog).getAllByDisplayValue("a1");
    expect(targets).toHaveLength(2);
    for (const input of targets) {
      expect(input).toHaveAttribute("name", "userId");
    }

    expect(within(dialog).getByLabelText("Motivo (auditado)")).toBeRequired();
    expect(
      within(dialog).getByLabelText("Motivo del cambio (auditado)"),
    ).toBeRequired();
    expect(
      within(dialog).getByRole("checkbox", { name: "Remuneraciones" }),
    ).toBeChecked();
    expect(
      within(dialog).getByRole("radio", { name: "Con acceso" }),
    ).toBeChecked();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Acceso a Módulos" }),
    ).toBeNull();
    expect(actionFor("Alba Admin", "Administrar accesos")).toHaveFocus();
  });

  it("sin el listado de accesos avisa en vez de ofrecer un árbol que borre módulos", () => {
    renderStaff([]);

    fireEvent.click(actionFor("Alba Admin", "Administrar accesos"));
    const dialog = screen.getByRole("dialog", { name: "Acceso a Módulos" });

    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      /Recarga la página/,
    );
    expect(
      within(dialog).queryByRole("button", { name: "Guardar módulos" }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Guardar acceso" }),
    ).toBeNull();
    expect(within(dialog).queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("el pill y el radio se sincronizan cuando el servidor cambia el acceso", () => {
    const blocked = permissions.map((item) =>
      item.userId === "a1" ? { ...item, canAccess: false } : item,
    );
    const { rerender } = renderStaff(blocked);

    fireEvent.click(actionFor("Alba Admin", "Administrar accesos"));
    const dialog = screen.getByRole("dialog", { name: "Acceso a Módulos" });
    expect(within(dialog).getByText("Guardado: Bloqueado")).toBeVisible();
    expect(
      within(dialog).getByRole("radio", { name: "Sin acceso" }),
    ).toBeChecked();

    // Guardar módulos con el área bloqueada la habilita en el servidor.
    rerender(
      <UsersManager
        apiBaseUrl={API}
        counts={counts}
        modules={moduleTree}
        page={staffPage}
        permissions={permissions}
        query={staffQuery}
        today={TODAY}
      />,
    );

    const refreshed = screen.getByRole("dialog", { name: "Acceso a Módulos" });
    expect(within(refreshed).getByText("Guardado: Habilitado")).toBeVisible();
    expect(
      within(refreshed).getByRole("radio", { name: "Con acceso" }),
    ).toBeChecked();
  });
});
