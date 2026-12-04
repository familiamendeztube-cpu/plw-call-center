/*
# Etapa "Interesado" permitida en prospects (dueño 2026-12-04 c6, punto 10)

1. Resumen
   - El CHECK de prospects.stage no incluía 'interested', pero la aplicación ya la usa
     ("Interesado" primero en "Mis prospectos", badge verde). Sin esto, crear o actualizar un
     interesado desde las llamadas de Anna falla con una violación de la restricción.
   - Solo se amplía la lista de valores permitidos (ADD VALUE): no se modifica ni borra ningún
     dato, y todos los valores anteriores siguen siendo válidos.

2. Seguridad
   - Sin cambios de RLS, grants ni políticas.
*/
ALTER TABLE public.prospects DROP CONSTRAINT prospects_stage_check;
ALTER TABLE public.prospects ADD CONSTRAINT prospects_stage_check
CHECK (stage = ANY (ARRAY['new'::text, 'interested'::text, 'contacted'::text, 'demo_scheduled'::text, 'proposal_sent'::text, 'follow_up'::text, 'won'::text, 'lost'::text]));
