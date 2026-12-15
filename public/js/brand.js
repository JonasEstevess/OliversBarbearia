// Dados da barbearia usados no front (contatos e links).
// Para revender para outra barbearia, troque aqui e em server/catalog.js
// (o README tem a lista completa do que mudar).
export const BRAND = {
  name: "Nego Tayson Barbearia",
  shortName: "Nego Tayson",
  whatsapp: '5511951217241', // DDI + DDD + número, só dígitos
  phone: '(11) 95121-7241',
  instagram: 'oliversbarbearia01',
  address: 'R. Serra dos Dois Irmãos, 474, São Paulo',
};

// Rota no Google Maps até a barbearia.
export const directionsUrl = () =>
  `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(BRAND.address)}`;
