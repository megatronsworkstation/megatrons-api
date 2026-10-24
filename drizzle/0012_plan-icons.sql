-- Each ACTIVE plan gets its own icon from the set in src/modules/catalog/icons.ts, in creation
-- order. It keeps its current (legacy-mapped) icon only when that is one of its kind's icons and
-- still free; otherwise it takes the first free icon for its kind, then any free one. Before this,
-- plans created through the API got a fixed icon per tier (every Basic plan 'clock', whatever its
-- length), so a stored icon outside the plan's kind is not a choice worth keeping.
-- Legacy names are mapped on every plan; archived plans may share icons. Safe to run again.
DO $$
DECLARE
	icon_set text[] := array['clock', 'timer', 'hourglass', 'sun', 'sunrise', 'sunset', 'moon',
		'calendar', 'calendar-days', 'calendar-range', 'calendar-check', 'calendar-heart', 'crown',
		'gem', 'star', 'sparkles', 'rocket', 'briefcase', 'laptop', 'monitor', 'coffee', 'users',
		'presentation', 'door-open', 'armchair', 'lock', 'key-round', 'zap', 'leaf', 'building-2',
		'mic', 'headphones'];
	kind_icons text[];
	taken text[] := '{}';
	wanted text;
	chosen text;
	p record;
BEGIN
	FOR p IN
		SELECT id, icon, tier, duration_unit, duration_value, status FROM plans ORDER BY created_at, id
	LOOP
		kind_icons := CASE
			WHEN p.tier = 'VIP' THEN array['crown', 'gem', 'star', 'sparkles', 'rocket']
			WHEN p.tier = 'CONFERENCE' THEN array['presentation', 'users', 'mic', 'building-2', 'briefcase']
			WHEN p.tier = 'ADDON' THEN array['lock', 'key-round', 'laptop', 'monitor', 'headphones', 'armchair']
			WHEN p.duration_unit = 'HOURS' THEN array['clock', 'timer', 'hourglass', 'zap', 'coffee']
			WHEN p.duration_value = 1 THEN array['sun', 'sunrise', 'sunset', 'coffee']
			ELSE array['calendar-days', 'calendar-range', 'calendar-check', 'calendar', 'calendar-heart']
		END;
		wanted := CASE p.icon
			WHEN 'calendar-week' THEN 'calendar-range'
			WHEN 'calendar-month' THEN 'calendar-days'
			WHEN 'plus' THEN 'key-round'
			ELSE p.icon
		END;
		IF NOT (wanted = ANY (icon_set)) THEN
			wanted := kind_icons[1];
		END IF;
		chosen := wanted;
		IF p.status = 'ACTIVE' THEN
			IF NOT (wanted = ANY (kind_icons)) OR wanted = ANY (taken) THEN
				SELECT t.i INTO chosen
				FROM unnest(kind_icons || icon_set) WITH ORDINALITY AS t(i, n)
				WHERE NOT (t.i = ANY (taken))
				ORDER BY t.n
				LIMIT 1;
				IF chosen IS NULL THEN
					RAISE NOTICE 'No free plan icon left for plan %; it keeps %', p.id, wanted;
					chosen := wanted;
				END IF;
			END IF;
			taken := taken || chosen;
		END IF;
		IF chosen IS DISTINCT FROM p.icon THEN
			UPDATE plans SET icon = chosen WHERE id = p.id;
		END IF;
	END LOOP;
END $$;
