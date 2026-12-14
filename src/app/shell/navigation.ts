export interface NavItem {
  to: string;
  label: string;
}

export const AGENT_HOME = '/prospectos';
export const ADMIN_HOME = '/admin/resumen';

export const AGENT_NAV_ITEMS: NavItem[] = [
  { to: '/prospectos', label: 'Mis prospectos' },
  { to: '/hoy', label: 'Hoy' },
  { to: '/clientes', label: 'Clientes' },
  { to: '/seguimientos', label: 'Seguimientos' },
  { to: '/material-comercial', label: 'Material' },
  { to: '/mi-actividad', label: 'Mi actividad' },
];

export const ADMIN_NAV_ITEMS: NavItem[] = [
  { to: '/admin/resumen', label: 'Resumen' },
  { to: '/admin/clientes', label: 'Clientes' },
  { to: '/admin/agentes', label: 'Agentes' },
  { to: '/admin/prospectos', label: 'Prospectos' },
  { to: '/admin/asignaciones', label: 'Asignaciones' },
  { to: '/admin/solicitudes-ia', label: 'Solicitudes IA' },
  { to: '/admin/marcador-general', label: 'Marcador IA' },
  { to: '/admin/seguimientos', label: 'Seguimientos' },
  { to: '/admin/material-comercial', label: 'Material comercial' },
  { to: '/admin/integraciones', label: 'Integraciones' },
  { to: '/admin/outreach', label: 'Outreach Manager' },
  { to: '/admin/registro', label: 'Registro' },
  { to: '/admin/configuracion', label: 'Configuración' },
];
