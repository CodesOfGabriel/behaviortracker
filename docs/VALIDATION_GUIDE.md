# Procedimentos de validação com dados próprios

Este guia preserva os procedimentos reutilizáveis do piloto de desenvolvimento,
sem distribuir seus vídeos, seleção de frames, anotações ou resultados privados.
Use somente dados cuja utilização esteja autorizada e mantenha entradas e saídas
de pesquisa em `private/`, `datasets/` ou `training-runs/`. As condições de acesso
estão no [DATASET_CARD.md](research/DATASET_CARD.md).

## Referência humana

Defina os pontos anatômicos, visibilidade, oclusão, categorias e critérios de
exclusão antes da anotação. Preserve SHA-256 do vídeo, protocolo, dimensões,
timestamps, identificação de animal/sessão e a separação de treino/validação/teste.
Reserve gravações independentes antes de ajustar parâmetros; não trate frames
adjacentes do mesmo vídeo como amostras independentes.

O editor de referência humana implementa importação de manifesto e conferência
de vídeo, rascunho, envio à revisão e aprovação/rejeição por outro identificador.
A identidade é declarada no formulário: a auditoria deve verificar quem utilizou
cada identificador. Os observadores devem trabalhar independentemente, sem
consultar as predições. Registre discordâncias antes da adjudicação e preserve
as exportações CSV/JSON e o histórico. O fluxo e os controles disponíveis dependem
da interface do protocolo; veja [o estado da implementação](IMPLEMENTATION_STATUS.md).

## Comparação de filtros de pose

```sh
python3 scripts/compare-pose-filters.py \
  --pose private/validation/pose.csv \
  --reference private/validation/human-reference.csv \
  --video-sha256 SHA256_DO_VIDEO_ORIGINAL \
  --annotator OBSERVADOR_1 \
  --output private/validation/filter-comparison.json
```

Crie o diretório de saída e forneça as exportações da sua própria sessão. O
comparador preserva as entradas e escreve JSON, CSV e Markdown. MAE, RMSE e
PCK@5/10 px exigem pontos humanos visíveis, aprovados por outro identificador e
pareados no mesmo relógio nas variantes comparadas. Se houver dois observadores
aprovados no mesmo ponto, selecione um com `--annotator`. Confira a associação
entre pose e vídeo: o CSV canônico de pose não contém o SHA-256 do original.
PTS divergentes interrompem a comparação; sem referência aprovada, as métricas
espaciais ficam indisponíveis. Jitter, saltos, lacunas e cobertura são descritores,
não evidência de precisão anatômica. O filtro One Euro permanece experimental.

## Comparação anatômica em Campo Aberto

A [especificação pré-implementação do rastreamento anatômico V2](research/OFT_ANATOMICAL_TRACKING_V2.md)
documenta a auditoria do código, a variante híbrida proposta, as referências
primárias e os critérios de avaliação. O procedimento abaixo descreve a CLI atual.

Use `scripts/behavior/compare_oft_anatomy.py` para comparar os marcadores
existentes com o HRNet Wistar bruto e com o HRNet suavizado. Cada execução usa
o motor indicado em `--provider` para escolher recortes já observados. O HRNet e
o HRNet suavizado compartilham as mesmas predições. Para localizar erros de
recorte, o relatório indica onde faltou a caixa e onde um ponto humano ficou
fora dela. Trechos sem evidência suficiente ficam sem coordenadas. Pontes
curtas entre previsões compatíveis têm o estado `estimated`.

O comparador exporta focinho, centro da cabeça, nuca, dorso e base da cauda do
HRNet. A geometria atual fornece os dois marcadores de extremidade.
`--crop-margin` permite variar a margem externa por lado, como fração da caixa.
`--short-gap-crops` é uma intervenção diagnóstica opcional que usa a união de
caixas observadas vizinhas em lacunas curtas de detecção. A origem é registrada
como `neighbor_union`, separada de caixas observadas.

1. Selecione as gravações com `scripts/select-validation-pilot.py`. Prefira
   animais e sessões distintos e registre, antes da comparação, quais vídeos
   serão usados para desenvolvimento e quais ficarão reservados para o teste.
   Inclua caminhada, giros, recuo, rearing, parede e oclusão. Para medir duração
   das inversões, anote também sequências de quadros consecutivos. O trecho
   conhecido do CA01 em torno de 1:40 é útil como regressão de desenvolvimento.
2. Em **Arquivos › Referência humana**, anote `head_midpoint` como o centro da cabeça
   projetado na imagem, entre a linha dos olhos e a base das orelhas, e
   `tail_base` na junção da cauda com o tronco. Anote sobre o vídeo sem marcadores, use o estado de
   visibilidade de cada ponto, peça revisão por outro observador e exporte o
   CSV. Guarde o conjunto de referência e os relatórios em diretórios privados.
3. Use o vídeo efetivamente analisado, o `samples.jsonl` e seu
   `layer_manifest.json`. O CSV humano deve usar o SHA-256, os índices e o
   relógio desse vídeo. Se os motores receberam arquivos diferentes (por
   exemplo, original e cópia otimizada), faça uma avaliação por arquivo com
   referência nas coordenadas correspondentes e compare as variantes dentro de
   cada execução. Para isolar o efeito do motor, rode os dois sobre a mesma
   entrada quando possível. Mantenha um manifesto que relacione variantes da
   mesma gravação para que elas integrem a mesma partição.

Exemplo com o ambiente Python Wistar da aplicação, que já inclui DeepLabCut,
PyTorch, NumPy e OpenCV. O diretório de pesos contém o `pytorch_config.yaml` e
o checkpoint HRNet conferidos pelos hashes do pacote Wistar D+F v2.

```sh
python scripts/behavior/compare_oft_anatomy.py \
  --video private/validation/recording.mp4 --video-sha256 SHA256_DO_VIDEO \
  --samples private/validation/samples.jsonl \
  --manifest private/validation/layer_manifest.json \
  --models /caminho/para/models/wistar_df_v2 \
  --provider local --device cpu \
  --reference private/validation/human-reference.csv \
  --output private/validation/anatomy-local
```

No Colab, disponibilize a mesma revisão do repositório e use
`--provider colab --device cuda` em um runtime com GPU e DeepLabCut 3.0.2.
Use os artefatos da execução Colab como entrada. A opção `--ffprobe` aceita o
caminho do FFprobe empacotado pelo aplicativo. Use `--start-frame` e
`--end-frame` (exclusivo) para isolar um trecho. Preserve o limiar de confiança
escolhido no conjunto de desenvolvimento ao rodar o teste. O limiar inicial
é 0,60 e pode ser definido com `--confidence`. O score é a saída da rede.

O comparador escreve `predictions.csv` e `report.json` em um diretório novo.
`hrnet_candidates.csv` preserva os candidatos brutos, seus scores e a decisão
do filtro. `crops.csv` registra a caixa passada ao DLC e os offsets e escalas do
recorte efetivamente aplicado.
Ele registra tempos de carga, leitura, inferência e filtro separadamente. O
baseline vem dos artefatos existentes. Para medir o tempo do motor completo
ou a latência do Colab, registre também as execuções originais e os tempos de
decodificação, detecção, renderização e transferência conforme o ambiente. O
relatório registra a versão temporal do baseline para identificar artefatos
históricos.

Com referência aprovada, o relatório inclui erro mediano e P95 em pixels,
PCK a 10 px, cobertura entre pontos visíveis e inversões nos quadros em que
ambos os pontos são visíveis e comparáveis. Uma inversão exige que cada
previsão fique mais próxima do outro ponto com uma margem de 10% da distância
humana cabeça–cauda. A duração de cada episódio é um limite inferior entre
quadros consecutivos anotados. Estimativas em lacunas são contabilizadas à
parte. Sem referência aprovada, o campo de precisão fica indisponível.

## Validação do Wistar Lab V1 e da recuperação de orientação

1. Congele o vídeo original e seus PTS, as caixas, a transformação dos recortes e o SHA-256 do modelo. Compare OpenCV, Wistar Lab V1 e a segunda passagem com a mesma configuração corporal. Confira a igualdade das métricas clássicas e dos PTS ao ativar a anatomia. Na ablação de recorte, registre cada mudança de caixa e a ocupação efetiva do animal na entrada da rede.
2. Anote visibilidade e localização por landmark de forma cega. Para orientação, registre uma seta humana do posterior para o anterior com a predição oculta. Depois, em uma etapa assistida, revise a qualidade do eixo e a identidade da extremidade anterior. Mantenha identificação do observador, procedência da anotação, frame e PTS. Divida o acervo por sessão ou animal e reserve uma partição separada para ajuste de limiares. Quadros de uma gravação usada no desenvolvimento servem para regressão.
3. Calcule o erro espacial em pixels originais. Registre separadamente PCK a 10 px e PCK a 10% da distância humana entre o centro da cabeça e a base da cauda, incluindo o denominador elegível. Compare candidatos brutos e acertos emitidos, cobertura de pontos visíveis, falsa emissão em oclusão e qualidade dos novos sentidos. Relate erro polar, casos acima de 90° e 150° e inversões por troca das duas extremidades. Use erro axial módulo 180° quando houver apenas um eixo geométrico.
4. Meça recorte, inferência, tracking e exportação separadamente. Teste paridade FP32 no tensor, na coordenada remapeada e nas decisões do limiar. Inclua padding, oclusões e casos limítrofes. Registre tolerâncias, backend e tempo de processamento de vídeo completo à parte. Compare as condições de referência com o mesmo suporte de quadros.

O [registro de evidências do Wistar Lab V1](research/WISTAR_LAB_V1_EVIDENCIAS.md) documenta as amostras e os resultados das duas gravações de desenvolvimento. A [documentação da execução local](research/WISTAR_LAB_V1_LOCAL.md) descreve as saídas e a opção de recuperação.

## Benchmark do motor OpenCV

```sh
python3 scripts/benchmark-opencl.py \
  --case sessao:private/validation/video.mp4:private/validation/config.json \
  --python PYTHON_COM_OPENCV \
  --warmups 1 --repeats 2 --versions current \
  --output private/validation/benchmark.json
```

Use geometria/configuração própria, registre o ambiente, carga da máquina,
versões e hashes. O script registra CPU/OpenCL, cobertura, recursos, tempos e
comparações pareadas. `OpenCL solicitado` só indica uso efetivo da GPU quando
`computeBackend` o confirmar. Comparações com `--versions both` incluem todas
as diferenças entre `HEAD` e a árvore de trabalho. Tempo de processamento não
mede precisão anatômica. Consulte também o
[processamento clássico](local-classical-processing.md) para preparar filas de
revisão e comparar execuções preservando os dados originais.

## Limites e preservação

Testes sintéticos verificam contratos e regressões; não substituem anotação
independente, concordância entre observadores nem validação em novos animais e
sessões. Erros de início/fim de eventos exigem rótulos humanos temporais aprovados
e um comparador correspondente. Nenhum resultado ou tamanho de amostra é
estabelecido por este guia. Preserve os dados e ambientes em armazenamento privado
apropriado, conforme [REPRODUCIBILITY.md](REPRODUCIBILITY.md).
