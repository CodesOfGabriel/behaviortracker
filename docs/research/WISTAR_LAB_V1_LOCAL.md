# Wistar Lab V1 no processamento local

O **Wistar Lab V1 — Experimental** é um método local opcional para Labirinto Radial. Ele usa o DeepLabCut ResNet-50 da variante C congelada. Em novas análises locais de Campo Aberto, selecione **Máquina local** e clique em **Analisar** para executar o **ResNet-50 D com localizador aprendido**. Na primeira análise, o aplicativo baixa os dois modelos ONNX, verifica o tamanho e o SHA-256 e guarda os arquivos no cache para reutilização. A validação científica em sessões independentes está pendente. [Release dos pesos](https://github.com/CodesOfGabriel/behaviortracker/releases/tag/models-oft-resnet50-d-2026.12.05)

O [histórico experimental e evidências](WISTAR_LAB_V1_EVIDENCIAS.md) reúne os testes de recorte, treinamento, pose, hardware e recuperação de orientação, com denominadores e referências científicas.

## Instalação e execução

1. Em um experimento de Labirinto Radial com vídeo e geometria, selecione **Máquina local**.
2. Em **Modelo local**, escolha **OpenCV** ou **Wistar Lab V1 — Experimental** e clique em **Analisar**.

Nas execuções anteriores de Campo Aberto com **Wistar Lab V1 com recuperação de orientação — Experimental**, a segunda passagem verificava recortes alternativos do vídeo original em quadros sem sentido definido. O arquivo `wistar-orientation-recovery.jsonl` guarda o eixo do tronco, o sentido cabeça–cauda e a direção da cabeça em campos distintos. O visualizador identifica as estimativas da segunda passagem.

O aplicativo usa o Python 3 disponível no computador para criar o ambiente de inferência local quando necessário. Na primeira execução Wistar, ele instala o ONNX Runtime CPU 1.24.3 e baixa o grafo de aproximadamente 95 MB da release indicada no manifesto. A interface mostra o andamento. A conexão é necessária para a preparação inicial. O aplicativo verifica o tamanho e o SHA-256 antes de ativar o arquivo. Experimentos posteriores reaproveitam o cache verificado e podem rodar offline. O instalador leva apenas o manifesto do modelo. [Release dos pesos](https://github.com/CodesOfGabriel/behaviortracker/releases/tag/models-wistar-lab-v1-c-2026.11.30) · [Manifesto versionado](../../models/wistar_lab_v1/manifest.json) · [Aviso de procedência](../../models/wistar_lab_v1/NOTICE.md).

Nas análises longas, o Wistar Lab mede os primeiros oito recortes novos em diferentes números de threads, tamanhos de lote e aceleradores disponíveis. A configuração escolhida é a mais rápida entre as que atendem às tolerâncias. O perfil fica em cache por 24 horas e a configuração acelerada é conferida com recortes do próximo vídeo antes de ser reutilizada. Análises curtas usam um perfil CPU proporcional aos recursos da máquina.

No Windows, o runtime opcional DirectML é preparado sob demanda em um diretório separado do runtime CPU. O seletor testa os adaptadores que conseguirem abrir o modelo. Em outros sistemas, o seletor compara os providers locais compatíveis quando estiverem disponíveis no ambiente ONNX. O perfil CPU serve como referência e como recuperação em caso de falha. [DirectML](https://onnxruntime.ai/docs/execution-providers/DirectML-ExecutionProvider.html) · [CUDA](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html) · [Core ML](https://onnxruntime.ai/docs/execution-providers/CoreML-ExecutionProvider.html).

A comparação exige no máximo 0,05 px de diferença nas coordenadas e 0,0001 no score, com as mesmas decisões de emissão. Durante a análise, pontos perto do limiar ou do padding e uma amostra periódica passam pela CPU de referência. O grafo FP32, a resolução dos recortes e os timestamps originais são usados em toda a execução. A interface mostra a configuração escolhida e os FPS. Os resultados registram o backend por previsão bruta e os recortes reutilizados do cache.

A análise anatômica usa o vídeo original e os timestamps da execução corporal. A escolha **OpenCV** usa o detector corporal e seu ambiente local. O retrospecto registra a antiga importação manual do grafo. A execução descrita aqui segue o manifesto versionado e o download automático.

## Detecção, coordenadas e estados

- Campo Aberto reutiliza o detector corporal OpenCV e a infraestrutura híbrida. Labirinto Radial usa o detector `ram_color_geometry_v2` que acompanha o aplicativo. A série experimental RAM v11 Color arquivada é uma referência de desenvolvimento para comparações pareadas.
- A caixa corporal define um recorte quadrado separado, com lado igual ao dobro da maior dimensão corporal e mínimo de 29 px. A transformação afim preserva a proporção, aplica padding preto quando necessário e produz uma entrada RGB 512 × 512. O grafo executa a normalização ImageNet, o backbone ResNet-50, os heads, os offsets de localização e a decodificação na mesma ordem do checkpoint DLC.
- Cada quadro registra `nose`, `head_midpoint`, `neck` e `tail_base`. O limiar inicial é 0,55. Uma coordenada `observed` é uma previsão neural que passou pelos critérios de aceitação. Uma coordenada `estimated` requer evidência explícita. Os pontos desta versão são aceitos ou desconhecidos. As estimativas publicadas estão no eixo e no skeleton; o eixo estimado nunca preenche a base da cauda.
- Uma coordenada `unknown` pode conservar a previsão bruta e seu score para inspeção. O esquema registra rejeições por limiar e padding. Perda ou incerteza corporal impede a emissão do recorte e da anatomia.

## Orientação e skeleton

| Nível | Evidência |
| --- | --- |
| 1 · `observed` | Centro da cabeça e base da cauda aceitos com distância plausível. Quando disponível, verifica a coerência com o eixo corporal sem sentido. |
| 2 · `estimated` | Evidência geométrica e anatômica. Em Campo Aberto, focinho ou nuca e contorno. No RAM, focinho com projeção suficiente no braço e contorno compatível, com geometria de eventos confirmada. |
| 3 · `unoriented` | Contorno corporal confiável com extremidades sem identificação. O ângulo representa um eixo módulo 180°. |
| `unknown` | Sem evidência suficiente de eixo. A visualização ainda pode exibir a caixa e o centro corporais. |

O nível 2 no RAM exige posição fora do centro e dos potes, permanência no mesmo braço em quadros adjacentes quando há observação anterior e ausência de indícios de giro. A continuidade admite só o quadro imediatamente posterior a um eixo de nível 1, em até 125 ms, com posição, região e contorno compatíveis. O novo estado deixa de ser elegível para propagar outro quadro. Viterbi, Kalman e fluxo óptico seguem nos caminhos existentes de tracking e reconstrução. As coordenadas brutas do Wistar Lab têm proveniência própria.

O skeleton curvilíneo segue o contorno corporal. Pontos neurais aceitos podem ancorar extremidades quando a ligação permanece dentro da silhueta. A visualização distingue os landmarks por cor e o traçado por estado. O ângulo estimado aparece na legenda, deixando a linha corporal visível. No MP4, o centro da caixa só é marcado quando falta o skeleton. A exibição de previsões brutas é opcional no vídeo original interativo.

## Resultados, retomada e rollback

`wistar-lab.jsonl` é uma série complementar com índice de quadro, timestamp, versão e SHA-256 do modelo, caixa corporal, transformação do recorte, localização experimental, candidatos brutos, pontos usados, fontes, incerteza e elegibilidade. As métricas clássicas continuam vindo da série corporal. A camada anatômica permanece fora de métricas científicas automáticas, incluindo rearing e consumo de recompensa.

O cache de inferência identifica vídeo, modelo, quadro e transformação espacial. Durante cancelamento, lotes completos ficam disponíveis para reaproveitamento em nova execução. A publicação do JSONL anatômico é atômica e ocorre após a série completa. A interface mostra cobertura dos quatro pontos e disponibilidade dos níveis de orientação e permite exportar o JSONL.

No Labirinto Radial, escolha **OpenCV** em **Modelo local** para usar o detector corporal sozinho. Os resultados anteriores continuam acessíveis no histórico. A variante A congelada fica no acervo experimental para comparação, com sua proveniência original.

## Verifica??o

- A auditoria de exporta??o compara PyTorch e ONNX em FP32, incluindo recortes com padding. O [manifesto do modelo](../../models/wistar_lab_v1/manifest.json) registra a amostra t?cnica e as diferen?as observadas.
- Os testes do motor conferem a preserva??o da s?rie corporal e dos timestamps ao ativar a anatomia. Os ensaios de v?deo e de revis?o mant?m os resultados de desenvolvimento no acervo privado.
- A escolha de limiares e a ado??o como padr?o dependem de valida??o em grava??es independentes. Veja os [crit?rios de valida??o](../VALIDATION_GUIDE.md#valida??o-do-wistar-lab-v1-e-da-recupera??o-de-orienta??o) e a [bibliografia do projeto](WISTAR_LAB_V1_EVIDENCIAS.md#refer?ncias-cient?ficas-e-t?cnicas).
