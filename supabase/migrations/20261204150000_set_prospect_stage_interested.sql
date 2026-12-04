/*
# Cambiar un prospecto a "Interesado" desde la app (2026-12-04)

1. Resumen
   - La etapa 'interested' ("Interesado") ya existe en la tabla (20261204050000) y en la lista de
     etapas de la app, pero `set_prospect_stage` todavía la rechazaba ("Etapa no válida."), y la
     app mostraba "No se pudo guardar el cambio." al elegir Interesado en "Etapa de venta".
   - Solo se agrega 'interested' a la lista de etapas permitidas. Todo lo demás queda igual:
     permiso (dueño del prospecto o administrador), bitácora de cambio de etapa y la cola de
     asignación al ganar o perder.

2. Seguridad
   - Misma función SECURITY DEFINER con search_path vacío. CREATE OR REPLACE conserva los
     permisos de EXECUTE que ya tenía.
*/

CREATE OR REPLACE FUNCTION public.set_prospect_stage(p_prospect_id uuid, p_stage text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner text;
  v_old_stage text;
BEGIN
  IF NOT public.can_access_prospect(p_prospect_id) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;
  IF p_stage NOT IN ('new', 'interested', 'contacted', 'demo_scheduled', 'proposal_sent', 'follow_up', 'won', 'lost') THEN
    RAISE EXCEPTION 'Etapa no válida.';
  END IF;

  SELECT p.owner_id, p.stage INTO v_owner, v_old_stage
  FROM public.prospects p WHERE p.id = p_prospect_id FOR UPDATE;

  UPDATE public.prospects SET stage = p_stage, updated_at = now() WHERE id = p_prospect_id;

  IF v_owner IS NOT NULL AND v_old_stage IS DISTINCT FROM p_stage THEN
    INSERT INTO public.activity_events (agent_id, prospect_id, kind, summary)
    VALUES (v_owner, p_prospect_id, 'stage_change', 'Etapa actualizada');
  END IF;

  IF p_stage IN ('won', 'lost') THEN
    PERFORM public.process_waiting_queue();
  END IF;
END;
$$;
