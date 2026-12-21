// Synthetic, offline fixtures based on the two documented HiringRoom layouts.
// These are not saved responses and do not establish live-site compatibility.
export const ORIGIN = 'https://example.hiringroom.com';
export const A = '6ac3994e7dbf11ff30e9e4a0';
export const B = '68f649bb858e6afd8ee32f7c';
export const C = '6ace46d77eb33695e8c09ba5';
export const postingUrl = id => ORIGIN + '/jobs/get_vacancy/' + id;
export const BODY = 'Desarrollar aplicaciones y automatizaciones para clientes de Argentina. ' +
  'Trabajar con React, TypeScript, SQL y Git, colaborar con el equipo y revisar código. ' +
  'Aceptamos proyectos personales y experiencia académica. Trabajo remoto y capacitación continua.';
export function card(id = A, title = 'Desarrollador Junior') {
  return `<a href='/jobs/get_vacancy/${id}'><div><h4 class='card name__vacancy'>${title}</h4>` +
    "<i class='hr-Location-pin'></i> Córdoba, Argentina</div></a>";
}
export function structured(id = A, fields = {}) {
  const posting = { '@type': 'JobPosting', url: postingUrl(id), title: 'Desarrollador Junior',
    description: '<p>' + BODY + '</p>', datePosted: '2026-10-01',
    jobLocation: { address: { addressLocality: 'Córdoba', addressCountry: 'Argentina' } }, ...fields };
  return '<script type="application/ld+json">' + JSON.stringify(posting) + '</script>';
}
export function detail(title = 'Desarrollador Junior', body = BODY) {
  return `<html><h2>${title}</h2><h6>Descripción del puesto</h6><p>${body}</p>` +
    '<h6>Requisitos</h6><ul><li>Conocimientos de programación.</li></ul>' +
    '<h6>Beneficios</h6><p>Capacitación.</p><h6>Detalles</h6>' +
    '<p>Datos adicionales</p><h5>Nosotros</h5><p>FOOTER MUST NOT ENTER JD</p></html>';
}
