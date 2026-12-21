# Career Ops Argentina

Adapté [Career Ops](https://github.com/career-ops-hq/career-ops) para buscar trabajo en Argentina. El proyecto original ya exploraba portales, comparaba avisos con un perfil y generaba informes y CV. Mi trabajo se centró en sumar fuentes locales, decidir qué ofertas merecen una segunda mirada y poder retomar una evaluación interrumpida.

[Comparar mis cambios con la base original](https://github.com/Geronchox/career-ops-argentina/compare/62d4db9b117a42df69a2febdcf7af2ae87736e62...main) · [Ver las pruebas](tests/) · [Guía del proyecto original en español](README.es.md)

## Probalo con tres ofertas

Un perfil ficticio busca un puesto de soporte de jornada parcial con un mínimo de **$800.000 netos fijos al mes**. Los tres avisos tienen el mismo puntaje inicial. Solo cambia la remuneración.

| Aviso | Resultado | Motivo |
| --- | --- | --- |
| $900.000 netos fijos | Avanzar | Alcanza el mínimo. |
| $900.000 brutos | Revisar | Falta confirmar cuánto queda en mano. |
| $700.000 netos fijos + $400.000 en comisiones | Descartar | El monto garantizado queda por debajo del mínimo. |

Con Node.js 24 y pnpm, desde la raíz del repositorio, ejecutá

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm demo
```

La [demo](scripts/demo-argentina.mjs) usa el mismo extractor y las mismas reglas que la aplicación. Los puntajes del modelo están simulados. Después de instalar las dependencias podés correrla sin conexión, sin claves y sin cargar tu CV.

## Qué agregué

| Problema | Implementación y pruebas |
| --- | --- |
| Cada portal publica los avisos de una manera distinta. | Integré [UTN FRC](providers/utn-frc.mjs), [Universia Argentina](providers/universia.mjs), [Empleos IT](providers/empleosit.mjs) y [HiringRoom](providers/hiringroom.mjs). En la UTN, por ejemplo, [un aviso sin título ya no hace perder el resto](tests/providers/utn-frc.test.mjs). |
| Un modelo puede confundir un requisito deseable con uno obligatorio. | Conecté [LinkedIn](linkedin-discover.mjs) con la [clasificación local en Ollama](ollama-triage.mjs). Separé el criterio del modelo de las reglas de [experiencia](lib/experience-extractor.mjs), [ubicación](tests/triage-location-review.test.mjs) y [sueldo por moneda y jornada](tests/compensation-requirements.test.mjs). |
| Una oferta pendiente podía quedar fuera de la lista de resultados. | [Recupero los avisos guardados](triage-results.mjs) con su puntaje, enlace y motivo de revisión. [Las pruebas](tests/triage-results.test.mjs) cubren duplicados y cambios de veredicto. |
| Si se corta la generación del CV, repetir la evaluación cuesta tiempo y llamadas al modelo. | Añadí [respuestas estructuradas](lib/structured-evaluation.mjs), [proveedores configurables](lib/structured-provider.mjs) y [puntos de recuperación](lib/structured-checkpoint.mjs). Una [prueba de integración](tests/structured-resume-integration.test.mjs) simula tres interrupciones y verifica que queden un solo informe y un solo PDF. |
| Varias instalaciones tienen que recibir mejoras sin mezclar perfiles. | Adapté el [actualizador](update-system.mjs) para distribuir el código desde esta edición y conservar los archivos locales. Agregué [pruebas de actualización, respaldo y soporte de pnpm](tests/updater-fork-source.test.mjs). |

## Para ir más allá de la demo

- **Probar las decisiones y la recuperación** con `node --test tests/compensation-requirements.test.mjs tests/structured-resume-integration.test.mjs`.
- **Configurar la búsqueda** con el [perfil de ejemplo](config/profile.example.yml) y la [guía de portales](docs/SUPPORTED_JOB_BOARDS.md). Ajustá la ciudad, la experiencia y los montos de ejemplo a tu caso antes de filtrar avisos reales.
- **Usar la aplicación completa** con la [guía de instalación](docs/SETUP.md) y los [comandos disponibles](docs/SCRIPTS.md). Para usar Codex, consultá [CODEX.md](CODEX.md) y las opciones de prompt interactivo o `codex exec`. Cada proveedor puede requerir su propia configuración.

| Alcance | Qué queda en tus manos |
| --- | --- |
| Postulaciones | Vos revisás las recomendaciones y enviás cada postulación. *The system never submits an application.* <!-- hitl: absolute guarantee. Keep the prohibition explicit in translations. --> |
| Datos personales | Conservá tu CV, credenciales, perfil e informes en tu instalación local. Revisá el [contrato de datos](DATA_CONTRACT.md) antes de compartir cambios. |

## Origen y licencia

Partí de [Career Ops v1.29.0](https://github.com/career-ops-hq/career-ops/tree/62d4db9b117a42df69a2febdcf7af2ae87736e62), creado por Santiago Fernández de Valderrama y su comunidad. La base incluye el formato de informe A–H. Esta edición reúne mis cambios en un commit sobre esa base para que se puedan revisar sin trasladar el historial de trabajo privado.

Adaptación de [Gerónimo Ruiz](https://github.com/Geronchox) · [Licencia MIT](LICENSE).
